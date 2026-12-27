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
import { publishSnapshot, publishedRefs, publicationRef, publicationKey, rankDigest } from "../worker/lib/publication-gate.js";
import { createControlRecord, acquireLease, quiesce, drain, rotate, reconcile, reopen, close, publicationGaps, restoreGaps, EFFECT } from "../worker/lib/recovery-fence.js";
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
  const rows = await publishedRefs(back.db), restoredRefs = point.map((x) => x.ref);
  const gaps = await publicationGaps(c, { rows, restoredRefs });
  check("the lost correction is named, with the uncorrected snapshot readers would get", rows[0].ref === restoredRefs[0] && gaps.lost.length === 1
    && gaps.lost[0].ref === publicationRef(w.corrected.b.header) && gaps.lost[0].replaced_by.join() === restoredRefs[0], gaps);
  const rec = await reconcile({ rows: [], restoredRefs: [], currentGeneration: 2, inventory: { complete: true }, release: { generation: 1, refs: [] }, publications: gaps, verify: async () => "ok", at: AT });
  const plain = await reconcile({ rows: [], restoredRefs: [], currentGeneration: 2, inventory: { complete: true }, release: { generation: 1, refs: [] }, publications: { lost: [], stale: [], unexplained: [] }, verify: async () => "ok", at: AT });
  check("the reconciliation record lists it, and its digest covers it", rec.ok && rec.lost_publications.length === 1 && rec.digest !== plain.digest, rec);
  const open = (extra) => reopen(c, { generation: 2, reconciliation: rec, approval: { approver: "test-owner", digest: rec.digest, ...extra }, at: AT });
  check("an approval that does not mention it cannot reopen", (await open()).error === "lost_publications_not_acknowledged" && (await open({ lost_publications: 2 })).error === "lost_publications_not_acknowledged");
  check("still closed: the correction cannot be published yet", refusal(await publish(back.db, back.corrected, { control: c })) === "restoration-fence:not_open:reconciling");
  check("an approval that states the number reopens", (await open({ lost_publications: 1 })).ok);
  const snap = await back.db.prepare("SELECT snapshot_id FROM rank_snapshots").first();
  const redo = await publish(back.db, back.corrected, { control: c, restates: snap.snapshot_id, note: "test correction" });
  check("the correction is published again under the new generation, and no gap is left", redo.result === "applied" && redo.fence.generation === 2
    && !(await publicationGaps(c, { rows: await publishedRefs(back.db), restoredRefs })).lost.length, redo);
  await close(c, { reason: "test", at: AT });
  check("closed again: refused", refusal(await publish(back.db, back.first, { control: c })) === "restoration-fence:not_open:closed");
  back.db.db.close(); fs.rmSync(dir, { recursive: true });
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
