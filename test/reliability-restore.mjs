// Reliability E3 (#755): publication passes the recovery fence. Real gate, real
// snapshot tables (node:sqlite), and the in-memory control record that shares
// its operations with the Durable Object. Synthetic data, offline.
//   node test/reliability-restore.mjs
import { TERMS } from "./lib/test-licences.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { cohortWorld, T, PUB, MIN } from "./lib/cohort-world.mjs";
import { readUniverse, assembleCohort } from "../worker/lib/cohort-assembly.js";
import { buildSnapshot } from "../worker/lib/rank-snapshot.js";
import { publishSnapshot, publishedRefs, publishedSnapshots, publicationRef, publicationKey, rankDigest } from "../worker/lib/publication-gate.js";
import { createControlRecord, acquireLease, quiesce, drain, rotate, reconcile, reopen, close, publicationGaps, restoreGaps, EFFECT } from "../worker/lib/recovery-fence.js";
import { handleV1Rankings } from "../worker/handlers/v1/rankings.js";
import { handleV1Coverage } from "../worker/handlers/v1/coverage.js";
import { readWriteFence, syncWriteFence } from "../worker/lib/publication-fence.js";
import { recoveryControlFromEnv } from "../worker/do/recovery-control-do.js";

const results = [];
function check(name, cond, detail) {
  results.push(!!cond);
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 700)));
}
const iso = (t) => new Date(t).toISOString(), NOW = iso(PUB), AT = NOW;
const LIC = (source) => ({ licence_id: `lic-${source}`, source, state: "active", redistribution: "api", attribution: null, upstreams: [source], effective: "2026-12-01", expires: null, decision_ref: "test-decision", terms: TERMS() });
const REG = { schema: "source-licences/1", reviewed_at: "2026-12-01", licences: ["src:venue", "src:agg", "src:chain"].map(LIC) };
// Thresholds that exist only to drive the function. Not proposals.
const GATES = Object.fromEntries(Object.entries({ entity_coverage: "0.1", withheld_rate: "0.9", unexplained_rank_changes: "0" }).map(([k, threshold]) => [k, { threshold, decision_ref: "test-decision" }]));

const world = async () => {
  const w = await cohortWorld();
  const make = async (size) => {
    const a = assembleCohort(await readUniverse(w.db, { at: T, knownAt: PUB }), { ...w.options, size }), b = await buildSnapshot(a.input);
    const records = { coverage: a.coverage, register: REG, gates: GATES,
      reconstruction: { content_hash: b.header.content_hash, rank_digest: await rankDigest(b.rows), reviewer_kind: "human", reviewer_role: "independent_reviewer", independent: true, completed_at: iso(T + 5 * MIN), evidence_ref: "test-record" },
      approval: { content_hash: b.header.content_hash, decision: "go", approver_role: "designated_owner", decided_at: iso(T + 6 * MIN), decision_ref: "test-decision" } };
    return { b, records };
  };
  const count = async () => (await w.db.prepare("SELECT COUNT(*) AS n FROM rank_snapshots").first()).n;
  return { db: w.db, first: await make(25), corrected: await make(24), count };
};
const publish = (db, { b, records }, o) => publishSnapshot(db, b, records, { now: NOW, ...o });
const refusal = (r) => (r.result === "refused-by-gate" ? r.gate.failing.map((f) => `${f.gate}:${f.reason}`).join() : r.result);
const effectsOf = async (c) => (await c.effects()).filter((e) => e.kind === EFFECT.PUBLISH);

/* ---- who may publish ---- */
{
  const w = await world();
  check("no record given: refused, nothing written", refusal(await publish(w.db, w.first)) === "restoration-fence:authority_unavailable" && await w.count() === 0);
  check("nothing bound in the environment: no record", recoveryControlFromEnv({}) === null && recoveryControlFromEnv(undefined) === null);
  const lost = createControlRecord(); lost.setAvailable(false);
  check("record lost: refused, nothing written", refusal(await publish(w.db, w.first, { control: lost })) === "restoration-fence:authority_unavailable" && await w.count() === 0);
  for (const [state, why] of [["quiesced", "not_open:quiesced"], ["reconciling", "not_open:reconciling"], ["closed", "not_open:closed"]]) {
    const r = await publish(w.db, w.first, { control: createControlRecord({ state }) });
    check(`record ${state}: refused, nothing written`, refusal(r) === `restoration-fence:${why}` && r.gate.decision === "refused" && await w.count() === 0, r.gate);
  }
  const c = createControlRecord();
  const no = await publish(w.db, { b: w.first.b, records: { ...w.first.records, approval: null } }, { control: c });
  check("refused by another gate: the record is not touched", refusal(no) === "owner-approval:not-recorded" && !(await c.effects()).length && !Object.keys((await c.get()).leases).length, no);
  const racing = { ...c, begin: async (x) => { await quiesce(c, { by: "o", at: AT }); await drain(c, { decide: async () => "cancel", at: AT }); return c.begin(x); } };
  check("the record is drained between lease and write: refused, nothing written", refusal(await publish(w.db, w.first, { control: racing })) === "restoration-fence:lease_revoked" && await w.count() === 0);
}

/* ---- what is recorded ---- */
{
  const w = await world(), c = createControlRecord(), h = w.first.b.header;
  const p = await publish(w.db, w.first, { control: c });
  const [e] = await effectsOf(c);
  check("published: on record with its content, place and generation, and the lease is released", p.result === "applied" && p.fence.generation === 1 && p.fence.current === true
    && e.ref === publicationRef(h) && e.ref.includes(h.content_hash) && e.key === publicationKey(h) && e.state === "done" && e.created && !Object.keys((await c.get()).leases).length, { p, e });
  check("published again: nothing changes", (await publish(w.db, w.first, { control: c })).result === "no-op" && (await effectsOf(c)).length === 1 && await w.count() === 1);
  const over = await publish(w.db, w.corrected, { control: c });
  const refused = (await effectsOf(c)).find((x) => x.ref === publicationRef(w.corrected.b.header));
  check("a build the tables refuse is recorded as not public", over.result === "rejected-conflict" && refused.state === "done" && refused.created === false, { over, refused });
  const fix = await publish(w.db, w.corrected, { control: c, restates: p.snapshot_id, note: "test correction" });
  check("…and once published as a correction, the same content is recorded as public", fix.result === "applied"
    && (await effectsOf(c)).filter((x) => x.created).map((x) => x.key).join() === [publicationKey(h), publicationKey(h)].join(), await effectsOf(c));
  const gaps = await publicationGaps(c, { rows: await publishedRefs(w.db), restoredRefs: [] });
  check("no restore, no gaps", !gaps.lost.length && !gaps.stale.length && !gaps.unexplained.length && !gaps.unknown.length, gaps);
}

/* ---- lost answers ---- */
{
  const w = await world(), c = createControlRecord(), ref = publicationRef(w.first.b.header);
  const broken = { prepare: (sql) => { if (/INSERT INTO coverage_metrics/.test(sql)) throw new Error("fixture: answer lost"); return w.db.prepare(sql); }, batch: (x) => w.db.batch(x) };
  let threw = false;
  try { await publish(broken, w.first, { control: c }); } catch { threw = true; }
  const unknown = (await publicationGaps(c, { rows: await publishedRefs(w.db), restoredRefs: [] })).unknown;
  check("the write fails half-way: thrown, outcome unknown, row found, lease released", threw && unknown.length === 1 && unknown[0].ref === ref && unknown[0].row_present && !Object.keys((await c.get()).leases).length, unknown);
  check("…and it is not reported as an evidence write with an unknown outcome", !(await restoreGaps(c, [])).unknown_outcomes.length);
  const later = createControlRecord({ generation: 2 }), view = { get: later.get, effects: c.effects };
  const g = await publicationGaps(view, { rows: await publishedRefs(w.db), restoredRefs: [] });
  check("…and after a restore, an unacknowledged row of the old generation is stale, not unexplained", g.stale.map((s) => s.generation).join() === "1" && !g.unexplained.length, g);
  check("…and publishing again settles it", (await publish(w.db, w.first, { control: c })).result === "no-op" && !(await publicationGaps(c, { rows: await publishedRefs(w.db), restoredRefs: [] })).unknown.length);

  const v = await world(), d = createControlRecord(), mute = { ...d, finish: async () => { throw new Error("fixture: record unavailable"); } };
  const said = console.error; console.error = () => {};
  const p = await publish(v.db, v.first, { control: mute });
  console.error = said;
  check("the record cannot be told: the result says applied and not acknowledged", p.result === "applied" && p.fence.current === null && (await effectsOf(d))[0].state === "started", p.fence);
}

/* ---- a restore that undoes a correction ---- */
{
  const w = await world(), c = createControlRecord();
  const p1 = await publish(w.db, w.first, { control: c }), point = await publishedRefs(w.db);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "restore-")), file = path.join(dir, "point.sqlite");
  w.db.db.exec(`VACUUM INTO '${file}'`); // the restore point
  await publish(w.db, w.corrected, { control: c, restates: p1.snapshot_id, note: "test correction" });
  await quiesce(c, { by: "o", at: AT }); await drain(c, { decide: async () => "cancel", at: AT }); await rotate(c, { restoreId: "r", at: AT });
  const back = { ...w, db: Object.assign(Object.create(D1.prototype), { db: new DatabaseSync(file) }) }; // D1 as it was
  await syncWriteFence(back.db, c, { now: AT });
  const { rows, write_fence } = await publishedSnapshots(back.db), restoredRefs = point.map((x) => x.ref);
  const gaps = await publicationGaps(c, { rows, restoredRefs, write_fence });
  check("the lost correction is named, with the uncorrected snapshot readers would get", rows[0].ref === restoredRefs[0] && gaps.lost.length === 1
    && gaps.lost[0].ref === publicationRef(w.corrected.b.header) && gaps.lost[0].replaced_by.join() === restoredRefs[0], gaps);
  const rec = await reconcile({ rows: [], restoredRefs: [], currentGeneration: 2, inventory: { complete: true }, release: { generation: 1, refs: [] }, publications: gaps, verify: async () => "ok", at: AT });
  const plain = await reconcile({ rows: [], restoredRefs: [], currentGeneration: 2, inventory: { complete: true }, release: { generation: 1, refs: [] }, publications: { lost: [], stale: [], unexplained: [], write_fence: gaps.write_fence }, verify: async () => "ok", at: AT });
  check("the reconciliation record lists it, and its digest covers it", rec.ok && rec.lost_publications.length === 1 && rec.digest !== plain.digest, rec);
  const open = (extra) => reopen(c, { generation: 2, reconciliation: rec, approval: { approver: "test-owner", digest: rec.digest, ...extra }, at: AT });
  check("an approval that does not mention it cannot reopen", (await open()).error === "lost_publications_not_acknowledged" && (await open({ lost_publications: 2 })).error === "lost_publications_not_acknowledged");
  check("still closed: the correction cannot be published yet", refusal(await publish(back.db, back.corrected, { control: c })) === "restoration-fence:not_open:reconciling");
  check("an approval that states the number reopens", (await open({ lost_publications: 1 })).ok);
  await syncWriteFence(back.db, c, { now: AT });
  const snap = await back.db.prepare("SELECT snapshot_id FROM rank_snapshots").first();
  const redo = await publish(back.db, back.corrected, { control: c, restates: snap.snapshot_id, note: "test correction" });
  check("the correction is published again under the new generation, and no gap is left", redo.result === "applied" && redo.fence.generation === 2
    && !(await publicationGaps(c, { rows: await publishedRefs(back.db), restoredRefs })).lost.length, redo);
  await close(c, { reason: "test", at: AT });
  check("closed again: refused", refusal(await publish(back.db, back.first, { control: c })) === "restoration-fence:not_open:closed");
  back.db.db.close(); fs.rmSync(dir, { recursive: true });
}

/* ---- a publication that pauses inside the write (migration 0090) ---- */
/** A database whose nth batch waits at the door, as a stalled Worker does. */
function pausing(db, nth = 1) {
  let resume, arrived, n = 0;
  const open = new Promise((r) => { resume = r; }), reached = new Promise((r) => { arrived = r; });
  return { db: { prepare: (sql) => db.prepare(sql), batch: async (x) => { if (++n === nth) { arrived(); await open; } return db.batch(x); } }, reached, resume };
}
const APPROVED = { approver: "test-owner" };
/** One complete recovery. The database is not rewound here unless the caller did so. */
async function recover(c, db, { sync = true, before = async () => {} } = {}) {
  await quiesce(c, { by: "o", at: AT }); await drain(c, { decide: async () => "cancel", at: AT });
  const restoredRefs = (await publishedRefs(db)).map((x) => x.ref);
  await rotate(c, { restoreId: "r", at: AT });
  const generation = (await c.get()).generation;
  await before();
  if (sync) await syncWriteFence(db, c, { now: AT });
  const publications = await publicationGaps(c, { ...await publishedSnapshots(db), restoredRefs });
  const rec = await reconcile({ rows: [], restoredRefs: [], currentGeneration: generation, inventory: { complete: true }, release: { generation: generation - 1, refs: [] }, publications, verify: async () => "ok", at: AT });
  const lost = rec.lost_publications?.length;
  const opened = await reopen(c, { generation, reconciliation: rec, approval: { ...APPROVED, digest: rec.digest, ...(lost ? { lost_publications: lost } : {}) }, at: AT });
  if (sync && opened.ok) await syncWriteFence(db, c, { now: AT });
  return { rec, opened, generation };
}
const covered = async (db) => (await db.prepare("SELECT COUNT(*) AS n FROM coverage_metrics").first()).n;
const permits = async (db) => (await db.prepare("SELECT generation FROM publication_permits ORDER BY generation").all()).results.map((r) => r.generation).join();
{
  const w = await world(), c = createControlRecord(), p = pausing(w.db);
  const late = publish(p.db, w.first, { control: c });
  await p.reached;
  const r = await recover(c, w.db);
  check("a whole recovery ends while a publication is paused at its write", r.rec.ok && r.opened.ok && r.generation === 2, r);
  p.resume();
  const l = await late;
  check("…the late write is refused by D1 itself, and leaves nothing: no snapshot, no coverage, no permit", refusal(l) === "restoration-fence:stale_generation_at_write"
    && await w.count() === 0 && await covered(w.db) === 0 && await permits(w.db) === "", l);
  const [e] = await effectsOf(c);
  check("…the journal says it was not made public, so no gap is reported", e.generation === 1 && e.state === "done" && e.created === false
    && Object.values(await publicationGaps(c, { rows: await publishedRefs(w.db), restoredRefs: [] })).filter(Array.isArray).every((x) => !x.length), e);
  const again = await publish(w.db, w.first, { control: c });
  check("…and the same content is published under the new generation", again.result === "applied" && again.fence.generation === 2 && await permits(w.db) === "2" && await covered(w.db) > 0, again);
}
{
  const w = await world(), c = createControlRecord(), p = pausing(w.db);
  const late = publish(p.db, w.first, { control: c });
  await p.reached;
  await recover(c, w.db); await recover(c, w.db);
  p.resume();
  check("two recoveries later: still refused", refusal(await late) === "restoration-fence:stale_generation_at_write" && (await c.get()).generation === 3 && await w.count() === 0);
}
{
  const w = await world(), c = createControlRecord(), first = await publish(w.db, w.first, { control: c }), p = pausing(w.db);
  const late = publish(p.db, w.corrected, { control: c, restates: first.snapshot_id, note: "test correction" });
  await p.reached; await recover(c, w.db); p.resume();
  const l = await late, status = async () => (await w.db.prepare("SELECT status FROM rank_snapshots").all()).results.map((x) => x.status).join();
  check("a late correction leaves the original as it was", refusal(l) === "restoration-fence:stale_generation_at_write" && await status() === "published", { l, s: await status() });
}
{
  // The copy moves on between the snapshot's batch and the coverage batch.
  const w = await world(), c = createControlRecord(), p = pausing(w.db, 2);
  const late = publish(p.db, w.first, { control: c }).then(() => null, (e) => e);
  await p.reached;
  const r = await recover(c, w.db);
  p.resume();
  const e = await late;
  check("stopped between snapshot and coverage: the coverage write is refused and thrown, outcome unknown", /publication_fence/.test(e?.message) && await w.count() === 1 && await covered(w.db) === 0 && r.opened.ok, { e: String(e), r });
  const redo = await publish(w.db, w.first, { control: c });
  check("…and publishing again under the new generation completes it", redo.result === "no-op" && redo.coverage === "applied" && await covered(w.db) > 0 && await permits(w.db) === "1,2", redo);
}
{
  // The write lands after the restore but before the copy moved on.
  const w = await world(), c = createControlRecord(), p = pausing(w.db);
  const late = publish(p.db, w.first, { control: c });
  await p.reached;
  const r = await recover(c, w.db, { before: async () => { p.resume(); await late; } });
  check("a write that lands before the copy moves is found, and holds the recovery", !r.rec.ok && r.rec.problems.map((x) => x.kind).join() === "stale_publication" && !r.opened.ok, r.rec);
}
{
  const w = await world(), c = createControlRecord(), r = await recover(c, w.db, { sync: false });
  check("a recovery that never moved the copy cannot pass", !r.rec.ok && r.rec.problems.map((x) => x.kind).join() === "write_fence_not_advanced" && !r.opened.ok, r.rec);
}
{
  const w = await world(), c = createControlRecord();
  const racing = await Promise.all([publish(w.db, w.first, { control: c }), publish(w.db, w.first, { control: c }), recover(c, w.db)]);
  const n = await w.count(), rows = await publishedRefs(w.db), journal = (await effectsOf(c)).filter((e) => e.created).map((e) => e.ref);
  check("publications racing a recovery: every public row is on record, and nothing is half written", n <= 1 && rows.every((x) => journal.includes(x.ref)) && (await covered(w.db) > 0) === (n === 1), racing);
}

/* ---- the copy in D1 ---- */
{
  const w = await world(), c = createControlRecord(), slow = { get: async () => old }, old = await c.get();
  await close(c, { reason: "test", at: AT });
  const closed = await syncWriteFence(w.db, c, { now: AT }), delayed = await syncWriteFence(w.db, slow, { now: AT });
  check("a delayed sync cannot open what was closed since, in the same generation", closed.state === "closed" && delayed.error === "copy_is_newer" && (await readWriteFence(w.db)).state === "closed", { closed, delayed });
  check("the same sync twice is fine", (await syncWriteFence(w.db, c, { now: AT })).ok);
  const fresh = createControlRecord();
  check("a control record that was lost and created again does not take over", (await syncWriteFence(w.db, fresh, { now: AT })).error === "copy_is_newer" && refusal(await publish(w.db, w.first, { control: fresh })) === "restoration-fence:stale_generation_at_write" && await w.count() === 0);
  const lost = createControlRecord(); lost.setAvailable(false);
  check("no control record: nothing is copied", (await syncWriteFence(w.db, lost, { now: AT })).error === "authority_unavailable");
  const refuses = async (sql) => { try { await w.db.prepare(sql).run(); return false; } catch (e) { return /publication_(fence|permits): /.test(e.message); } };
  check("the copy and the permits cannot be deleted, rewound or edited", await refuses("DELETE FROM publication_fence") && await refuses("UPDATE publication_fence SET generation = 0, control_version = 99")
    && await refuses("UPDATE publication_fence SET state = 'open'"));
}
{
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."), none = new D1(path.join(root, "migrations")), w = await world(), c = createControlRecord();
  check("no copy was ever made: no permit is given", await readWriteFence(none) === null && await none.prepare("INSERT INTO publication_permits VALUES ('x', 1, 'x')").run().then(() => false, (e) => /generation is not current/.test(e.message)));
  const { persistSnapshot } = await import("../worker/lib/rank-snapshot.js");
  const forgot = await persistSnapshot(w.db, w.first.b, { now: NOW }).then(() => null, (e) => e.message);
  check("a writer that forgets the permit is refused, and leaves nothing", /no permit for this snapshot/.test(forgot) && await w.count() === 0, forgot);
  const { computeCoverage, persistCoverage } = await import("../worker/lib/coverage.js"), { rows, header } = w.first.b;
  const bare = await persistCoverage(w.db, { ...header, snapshot_id: "rsn:none" }, computeCoverage({ header, rows, ...w.first.records.coverage }), { now: NOW }).then(() => null, (e) => e.message);
  check("…and so are coverage rows without one", /no permit for this snapshot/.test(bare) && await covered(w.db) === 0, bare);
  await publish(w.db, w.first, { control: c });
  const cols = (await w.db.prepare("SELECT * FROM rank_snapshots").first()), names = Object.keys(cols);
  const born = await w.db.prepare(`INSERT INTO rank_snapshots (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`).bind(...names.map((k) => ({ snapshot_id: "rsn:born-public", cohort_id: "other" }[k] ?? cols[k]))).run().then(() => null, (e) => e.message);
  check("…and a snapshot that is inserted as already public", /written as building first/.test(born), born);
  const moved = await reconcile({ rows: [], restoredRefs: [], currentGeneration: 2, inventory: { complete: true }, release: { generation: 1, refs: [] }, publications: { lost: [], stale: [], unexplained: [], write_fence: { generation: 2, state: "open" } }, verify: async () => "ok", at: AT });
  check("a copy that moved on but is open does not pass reconciliation", !moved.ok && moved.problems.map((x) => x.kind).join() === "write_fence_not_advanced", moved);
  check("the permits are append-only", await w.db.prepare("DELETE FROM publication_permits").run().then(() => false, (e) => /append-only/.test(e.message)));

  // What readers get.
  const env = { HEALTH_DB: w.db }, get = async (h, p) => (await h(new Request(`https://example.invalid${p}`), env, { now: () => PUB + MIN }));
  const all = async () => [await get(handleV1Rankings, "/api/v1/rankings/fungible"), await get(handleV1Coverage, "/api/v1/coverage?metric=entity&cohort=fungible")].map((r) => r?.status).join();
  const before = await all();
  await quiesce(c, { by: "o", at: AT }); await drain(c, { decide: async () => "cancel", at: AT }); await rotate(c, { restoreId: "r", at: AT }); await syncWriteFence(w.db, c, { now: AT });
  const during = await get(handleV1Rankings, "/api/v1/rankings/fungible"), body = await during.json();
  check("reads: served before, unavailable (not empty) while a restore is being checked", before === "200,200" && await all() === "503,503" && body.data?.error?.code === "registry_unavailable", { before, during: during.status, body });
  const g = await publicationGaps(c, { ...await publishedSnapshots(w.db), restoredRefs: (await publishedRefs(w.db)).map((x) => x.ref) });
  const rec = await reconcile({ rows: [], restoredRefs: [], currentGeneration: 2, inventory: { complete: true }, release: { generation: 1, refs: [] }, publications: g, verify: async () => "ok", at: AT });
  await reopen(c, { generation: 2, reconciliation: rec, approval: { ...APPROVED, digest: rec.digest }, at: AT }); await syncWriteFence(w.db, c, { now: AT });
  check("reads: a snapshot of the restore point is served again after reopening", await all() === "200,200", rec);
}

/* ---- one library ---- */
{
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."), files = fs.readdirSync(path.join(root, "worker"), { recursive: true }).filter((f) => f.endsWith(".js"));
  const defines = files.filter((f) => /export (async )?function (makeFence|admitWrite|acquireLease|fencedCommit|publishGate|fencedPublication)\b/.test(fs.readFileSync(path.join(root, "worker", f), "utf8")));
  check("one module defines the restoration fence", defines.join() === "lib/recovery-fence.js", defines);
}

const failed = results.filter((ok) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
