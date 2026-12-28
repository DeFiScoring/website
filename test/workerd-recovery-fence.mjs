/* The recovery drill (#755) on real workerd bindings.
 *
 * test/recovery-fence.mjs runs the sequence with in-memory stand-ins. Here the
 * control record is a Durable Object, the manifest is D1 under migration 0032,
 * the objects are in R2 and the cache is KV (Miniflare, persisted to disk).
 * D1 is restored in place: the table is dropped, recreated from the migration
 * and refilled from the restore point. The runtime is stopped and started
 * between the restore and the rotation. The drill runs twice.
 *
 * LOCAL SIMULATION. No outbound network, no production binding, no remote
 * restore; synthetic data only. UPDATE_REHEARSAL=1 rewrites the dated record.
 *   node test/workerd-recovery-fence.mjs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { build } from "esbuild";
import * as H from "../scripts/workerd-harness.mjs";
import { OBJECT_STATE, READ_STATE, putObject, readObject, expire, publishWithEvidence } from "../worker/lib/evidence-store.js";
import { createD1EvidenceManifest, createR2EvidenceBucket, EVIDENCE_BUCKET_BINDING } from "../worker/lib/evidence-runtime.js";
import {
  FENCE_STATE, createControlRecord, acquireLease, releaseLease, quiesce, drain, rotate, reconcile, reopen, close,
  admits, publicationOpen, servable, fencedManifest, withGenerations, restoreGaps, fencedPublication, publicationGaps, EFFECT,
} from "../worker/lib/recovery-fence.js";
import { permitStatement, readWriteFence, refusedByWriteFence, syncWriteFence } from "../worker/lib/publication-fence.js";
import { buildSnapshot, persistSnapshot, restateSnapshot } from "../worker/lib/rank-snapshot.js";
import { assembleCohort, readUniverse } from "../worker/lib/cohort-assembly.js";
import { cohortWorld, PUB, T } from "./lib/cohort-world.mjs";
import { durableControlRecord } from "../worker/do/recovery-control-do.js";

const RECORD = path.join(H.ROOT, "docs/rehearsals/2026-12-23-recovery-fence-workerd.json");
const MIGRATION = path.join(H.ROOT, "migrations/0032_evidence_objects.sql");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 700)));
}

const { Miniflare, convertV4MiniflareOptions } = await import(path.join(H.ROOT, "node_modules/miniflare/dist/src/index.js"));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "workerd-recovery-"));
const script = path.join(TMP, "worker.js");
await build({ entryPoints: [path.join(H.ROOT, "test/fixtures/recovery-control/entry.js")], bundle: true, format: "esm", platform: "neutral", outfile: script, logLevel: "silent" });

async function boot(state) {
  const mf = new Miniflare({
    ...convertV4MiniflareOptions({
      name: "recovery", modules: true, modulesRoot: TMP, scriptPath: script,
      compatibilityDate: H.readProdConfig().compatibility_date,
      d1Databases: { HEALTH_DB: "recovery-db" }, r2Buckets: [EVIDENCE_BUCKET_BINDING], kvNamespaces: ["CACHE"],
      durableObjects: { RECOVERY_CONTROL: { className: "RecoveryControlDO", useSQLite: true } },
      outboundService: () => new Response("outbound disabled", { status: 503 }),
    }),
    ...H.OFFLINE_RUNTIME_OPTIONS, resourcePersistencePath: state,
  });
  await mf.ready;
  const ns = await mf.getDurableObjectNamespace("RECOVERY_CONTROL");
  const control = (name) => durableControlRecord(ns.get(ns.idFromName(name)));
  return { mf, db: await mf.getD1Database("HEALTH_DB"), r2: await mf.getR2Bucket(EVIDENCE_BUCKET_BINDING), kv: await mf.getKVNamespace("CACHE"), control };
}

const AT = "2026-12-23T00:00:00Z";
const ENV = {
  taxonomy_version: "1", evidence_type: "market_feed", sub_kind: "spot_price", source_id: "synthetic_feed",
  licence_id: "synthetic-v1", licence_class: "synthetic", observed_at: "2026-12-22T23:59:00Z", ingested_at: AT,
  unit: "USD", value: "1", status: "observed", raw_ref: null,
};
const body = (n) => `{"asset":"synthetic-${n}","price_usd":"1.0${n}"}`;
const rowsOf = async (db) => (await db.prepare("SELECT * FROM evidence_objects ORDER BY ref").all()).results;
const storeFor = (rt, control, lease) => ({ bucket: createR2EvidenceBucket(rt.r2), manifest: fencedManifest(createD1EvidenceManifest(rt.db), control, lease) });
const put = (store, n) => putObject(store, { body: body(n), envelope: ENV }, { now: AT });
const text = async (r2, key) => { const o = await r2.get(key); return o ? o.text() : null; };

/** Put the table back to the restore point, in place, as D1 Time Travel does. */
async function restoreInPlace(db, rows) {
  await db.prepare("DROP TABLE evidence_objects").run();
  await H.execSqlFile(db, MIGRATION);
  for (const r of rows) {
    const cols = Object.keys(r);
    await db.prepare(`INSERT INTO evidence_objects (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).bind(...cols.map((c) => r[c])).run();
  }
}

async function drill(run) {
  const state = path.join(TMP, `state-${run}`), t0 = performance.now(), timings = {};
  const mark = (k) => { timings[k] = Math.round(performance.now() - t0); };
  const ok = {}, out = { ok, timings };
  let rt = await boot(state);
  try {
    await H.execSqlFile(rt.db, MIGRATION);
    let control = rt.control("evidence");
    ok["an object with no record refuses: no lease, publication closed"] =
      (await acquireLease(control, "writer-a", { now: AT })).error === "authority_unavailable" && !(await publicationOpen(control));
    await control.initialise({ by: "test-operator", at: AT });
    ok["the record is created once"] = (await control.initialise({ by: "test-operator", at: AT })).ok === false;

    // Generation 1. Objects 1 to 4 are in the restore point; 5 to 7 come after it.
    const A = (await acquireLease(control, "writer-a", { now: AT })).lease;
    let a = storeFor(rt, control, A);
    const e = {};
    for (const n of [1, 2, 3, 4]) e[n] = await put(a, n);
    const point = await rowsOf(rt.db), restoredRefs = point.map((r) => r.ref);
    e[5] = await put(a, 5);
    await expire(a, e[4].ref, { rule: "test-rule", reason: "test expiry", now: AT });
    e[6] = await put(a, 6);
    await expire(a, e[6].ref, { rule: "test-rule", reason: "test expiry", now: AT });
    // The insert reaches D1 but its acknowledgement is lost.
    const real = createD1EvidenceManifest(rt.db);
    const lossy = { ...real, async insertIfAbsent(row) { await real.insertIfAbsent(row); throw new Error("fixture: acknowledgement lost"); } };
    e[7] = await put({ bucket: a.bucket, manifest: fencedManifest(lossy, control, A) }, 7);
    ok["unknown write outcome: reported as failed, never as stored"] = e[7].state === OBJECT_STATE.WRITE_FAILED && e[7].reason === "manifest_write_failed";
    await rt.kv.put("score:test", JSON.stringify({ generation: A.generation, value: "old" }));

    // Writer B passes the lease check, then stops just before D1.
    const B = (await acquireLease(control, "writer-b", { now: AT })).lease;
    let resume, reached;
    const gate = new Promise((r) => { resume = r; }), atGate = new Promise((r) => { reached = r; });
    const paused = { ...real, async insertIfAbsent(row) { reached(); await gate; return createD1EvidenceManifest(rt.db).insertIfAbsent(row); } };
    const relay = { ...control, finish: async (x) => rt.control("evidence").finish(x) };
    const late = put({ bucket: a.bucket, manifest: fencedManifest(paused, relay, B) }, 8);
    await atGate;
    mark("generation_1");

    await quiesce(control, { by: "test-operator", at: AT });
    ok["quiesced: no new lease"] = (await acquireLease(control, "writer-c", { now: AT })).ok === false;
    out.unresolved = (await drain(control, { decide: async (w) => (w === "writer-a" ? "finished" : "cancel"), at: AT })).unresolved;
    const afterDrain = await put(a, 9);
    ok["drained: a writer without its lease cannot change D1"] = afterDrain.state === OBJECT_STATE.WRITE_FAILED && /lease_revoked/.test(afterDrain.error);
    await restoreInPlace(rt.db, point);
    // Damage found after the restore: object 2 is gone, object 3 was replaced.
    await rt.r2.delete(e[2].key);
    await rt.r2.put(e[3].key, "replaced");
    mark("restored");

    await rt.mf.dispose();
    rt = await boot(state);
    control = rt.control("evidence");
    const g = await control.get();
    ok["authority survives the D1 restore and a cold start"] = g.generation === 1 && g.state === FENCE_STATE.QUIESCED && (await rowsOf(rt.db)).length === 4;
    mark("cold_start");
    await rotate(control, { restoreId: "test-restore", at: AT });
    resume();
    const lateResult = await late;
    ok["the paused writer's row lands after the fence"] = lateResult.state === OBJECT_STATE.STORED && (await rowsOf(rt.db)).some((r) => r.ref === lateResult.ref);

    a = storeFor(rt, control, A);
    const stale = await put(a, 10);
    ok["a stale lease cannot change the restored timeline"] = stale.state === OBJECT_STATE.WRITE_FAILED && /stale_generation/.test(stale.error);
    const kv = JSON.parse(await rt.kv.get("score:test"));
    ok["queued work, a late callback and the KV entry are not admitted"] =
      (await Promise.all([{ generation: 1 }, { kind: "callback", generation: 1 }, kv].map((x) => admits(control, x)))).every((x) => !x);

    // Reconcile. The read goes through the fence, so lost tombstones count.
    const inventory = async () => { const l = await rt.r2.list(); return { complete: !l.truncated }; };
    const reconcileNow = async (over = {}) => reconcile({
      rows: await withGenerations(control, await rowsOf(rt.db)), restoredRefs, currentGeneration: 2, inventory: await inventory(),
      release: { generation: 1, refs: restoredRefs }, publications: await publicationGaps(control, { rows: [], restoredRefs: [], write_fence: { generation: 2, state: "closed" } }), verify: async (ref) => (await readObject(a, ref)).state, at: AT, ...over,
    });
    const gaps = await restoreGaps(control, await rowsOf(rt.db));
    out.gaps = gaps;
    ok["the journal names the write the restore lost"] = gaps.lost_writes.join() === e[5].ref;
    ok["the journal names both lost tombstones"] = gaps.lost_tombstones.join() === [e[4].ref, e[6].ref].sort().join();
    ok["the journal names the write whose outcome is unknown"] = gaps.unknown_outcomes.length === 1 && gaps.unknown_outcomes[0].ref === e[7].ref && gaps.unknown_outcomes[0].row_present === false;
    const reads = {};
    for (const n of [1, 2, 3, 4]) reads[n] = (await readObject(a, e[n].ref)).state;
    ok["correct, absent, altered and expired objects read differently"] =
      reads[1] === READ_STATE.OK && reads[2] === READ_STATE.MISSING && reads[3] === READ_STATE.TAMPERED && reads[4] === READ_STATE.EXPIRED;
    out.reads = reads;
    const bad = await reconcileNow();
    out.first = { problems: bad.problems.map((p) => p.kind).sort(), quarantined: bad.quarantined.length };
    ok["damaged evidence holds reconciliation with its own reasons"] = !bad.ok && out.first.problems.join() === "evidence_missing,evidence_tampered";
    ok["the paused writer's row is quarantined"] = bad.quarantined.length === 1 && bad.quarantined[0].ref === lateResult.ref;
    ok["a failing record cannot reopen, even when approved"] =
      (await reopen(control, { generation: 2, reconciliation: bad, approval: { approver: "test-owner", digest: bad.digest }, at: AT })).ok === false && !(await publicationOpen(control));
    ok["diagnosis overwrote and deleted nothing"] = (await text(rt.r2, e[3].key)) === "replaced" && (await text(rt.r2, e[5].key)) === body(5);
    ok["a partial inventory holds"] = !(await reconcileNow({ inventory: { complete: false } })).ok;
    ok["a contradictory release manifest holds"] = !(await reconcileNow({ release: { generation: 1, refs: [...restoredRefs, e[5].ref] } })).ok;

    // The operator repairs the two objects from a verified copy.
    await rt.r2.put(e[2].key, body(2));
    await rt.r2.put(e[3].key, body(3));
    const rec = await reconcileNow();
    out.record = rec;
    ok["repaired: reconciliation passes"] = rec.ok;
    ok["reopening needs approval of this record"] = (await reopen(control, { generation: 2, reconciliation: rec, approval: { approver: "test-owner", digest: bad.digest }, at: AT })).ok === false;
    ok["reopened under generation 2"] = (await reopen(control, { generation: 2, reconciliation: rec, approval: { approver: "test-owner", digest: rec.digest }, at: AT })).ok && await publicationOpen(control);
    mark("reopened");

    const C = (await acquireLease(control, "writer-c", { now: AT })).lease, c = storeFor(rt, control, C);
    const again = [await publishWithEvidence(c, ENV, { body: body(4) }, { now: AT }), await publishWithEvidence(c, ENV, { body: body(6) }, { now: AT })];
    ok["an expired object is not recreated, whether its row came back or not"] =
      again.every((r) => r.envelope.status === "unavailable" && r.evidence.reason === "expired_hash_not_rewritten") &&
      (await rt.r2.head(e[4].key)) === null && (await rt.r2.head(e[6].key)) === null;
    const back = [await put(c, 5), await put(c, 7), await put(c, 11)];
    ok["the lost write, the unknown write and a new one are stored under generation 2"] = back.every((r) => r.state === OBJECT_STATE.STORED);
    ok["matching restored bytes are reused, not rewritten"] = (await put(c, 1)).state === OBJECT_STATE.DUPLICATE;
    const final = await withGenerations(control, await rowsOf(rt.db));
    const unserved = final.filter((r) => !servable(r, { restoredRefs, currentGeneration: 2 }));
    ok["every row is servable except the stale writer's"] = final.length === 8 && unserved.length === 1 && unserved[0].ref === lateResult.ref;
    await releaseLease(control, "writer-c");
    out.history = (await control.get()).history.map((h) => h.step);
    mark("done");
    return out;
  } finally {
    await rt.mf.dispose();
  }
}

const runs = [];
for (const n of [1, 2]) runs.push(await drill(n));
for (const [i, r] of runs.entries()) {
  for (const [k, v] of Object.entries(r.ok)) check(`run ${i + 1}: ${k}`, v === true, { reads: r.reads, gaps: r.gaps, first: r.first });
  check(`run ${i + 1}: steps run in order`, r.history.join() === "initialise,quiesce,drain,rotate,reopen", r.history);
}
check("both runs give the same reconciliation digest", runs[0].record.digest === runs[1].record.digest, runs.map((r) => r.record.digest));

/* ---------- the Durable Object and the in-memory record behave the same ---------- */
{
  const rt = await boot(path.join(TMP, "state-same"));
  const trace = async (control) => {
    const seen = [], see = async (p) => { let v; try { v = await p; } catch (e) { v = { threw: e.message }; } seen.push(v); return v; };
    const L = (await see(acquireLease(control, "w", { now: AT }))).lease;
    await see(control.begin({ lease: L, ref: "r1", kind: "write", key: "k1" }));
    await see(control.finish({ ref: "r1", kind: "write", generation: 1, created: true }));
    await see(control.finish({ ref: "r2", kind: "write", generation: 1 }));
    await see(control.cas(99, { generation: 9 }));
    await see(control.begin({ lease: { writer: "x", generation: 1 }, ref: "r1", kind: "write" }));
    await see(control.begin({ lease: { writer: "w", generation: 2 }, ref: "r1", kind: "write" }));
    await see(quiesce(control, { by: "o", at: AT }));
    await see(quiesce(control, { by: "o", at: AT }));
    await see(control.quiesce({ by: "o", at: AT }));
    await see(rotate(control, { restoreId: "x", at: AT }));
    await see(releaseLease(control, "w"));
    await see(rotate(control, { restoreId: "x", at: AT }));
    await see(control.begin({ lease: L, ref: "r3", kind: "expire" }));
    await see(close(control, { reason: "test", at: AT }));
    await see(control.effects());
    return seen;
  };
  const durable = rt.control("same");
  await durable.initialise({ by: "o", at: AT });
  const fake = createControlRecord({ history: [{ step: "initialise", by: "o", at: AT, generation: 1 }] });
  const [x, y] = [await trace(durable), await trace(fake)];
  check("the same calls give the same answers from the Durable Object and the in-memory record", JSON.stringify(x) === JSON.stringify(y), { x, y });
  const many = await Promise.all(Array.from({ length: 6 }, (_, i) => acquireLease(rt.control("race"), `w${i}`, { now: AT })));
  check("…and an object nobody initialised still refuses under concurrency", many.every((r) => r.error === "authority_unavailable"), many);
  const race = rt.control("race");
  await race.initialise({ by: "o", at: AT });
  const won = await Promise.all(Array.from({ length: 6 }, (_, i) => acquireLease(race, `w${i}`, { now: AT })));
  check("concurrent leases: none is lost", won.filter((r) => r.ok).length === Object.keys((await race.get()).leases).length && won.some((r) => r.ok), won);
  await rt.mf.dispose();
}

/* ---------- quiesce in the losing order: a lease write lands after every read ---------- */
{
  const rt = await boot(path.join(TMP, "state-starve"));
  const durable = rt.control("starve");
  check("quiesce: refused while nobody initialised the record", (await quiesce(durable, { by: "o", at: AT })).error === "authority_unavailable");
  await durable.initialise({ by: "o", at: AT });
  const fake = createControlRecord({ history: [{ step: "initialise", by: "o", at: AT, generation: 1 }] });
  for (const [name, control] of [["Durable Object", durable], ["in-memory record", fake]]) {
    // Four publications take and release a lease each, forever: one write goes
    // in after every read this caller makes, and one before its quiesce arrives.
    let turn = 0;
    const traffic = async () => {
      const writer = `publish:${Math.floor(turn / 2) % 4}`, take = turn++ % 2 === 0;
      const r = take ? await acquireLease(control, writer, { now: AT }) : await releaseLease(control, writer);
      if (!r.ok) throw new Error(`fixture: traffic refused: ${r.error}`);
    };
    const contested = {
      ...control,
      get: async () => { const r = await control.get(); await traffic(); return r; },
      quiesce: async (x) => { await traffic(); return control.quiesce(x); },
    };
    const lease = await acquireLease(contested, "w", { now: AT });
    check(`${name}: in this order a read and compare-and-set gives up`, lease.error === "contended" && turn === 8, { lease, turn });
    const before = await control.get();
    const q = await quiesce(contested, { by: "o", at: AT }), after = await control.get();
    check(`${name}: quiesce still succeeds, and the record is quiesced`, q.ok && after.state === FENCE_STATE.QUIESCED && JSON.stringify(q.record) === JSON.stringify(after), { q, after });
    check(`${name}: it keeps the lease that landed just before it, and counts as one change`,
      Object.keys(after.leases).join() === "publish:0" && after.version === before.version + 2 && after.history.filter((h) => h.step === "quiesce").length === 1, { before, after });
    check(`${name}: no new lease afterwards`, (await acquireLease(control, "late", { now: AT })).error === "not_open:quiesced");
  }
  await rt.mf.dispose();
}

/* ---------- publication against the Durable Object, under real concurrency ---------- */
{
  const rt = await boot(path.join(TMP, "state-publish")), { db } = rt, control = rt.control("publish");
  await db.prepare("CREATE TABLE public_rows (ref TEXT PRIMARY KEY, place TEXT NOT NULL)").run();
  const rows = async () => (await db.prepare("SELECT ref, place AS key FROM public_rows ORDER BY ref").all()).results;
  const publish = (n, c = control, hold = null) => fencedPublication(c, { ref: `snapshot:${n}`, key: `place-${n}`, now: AT }, async () => {
    if (hold) { hold.reached(); await hold.released; }
    const { meta } = await db.prepare("INSERT OR IGNORE INTO public_rows VALUES (?, ?)").bind(`snapshot:${n}`, `place-${n}`).run();
    return { public: true, value: meta.changes };
  });
  check("publish: refused while nobody initialised the record, nothing written", (await publish(0)).error === "authority_unavailable" && (await rows()).length === 0);
  await control.initialise({ by: "o", at: AT });
  const same = await Promise.all(Array.from({ length: 4 }, () => publish(1)));
  check("publish: four parallel attempts at one snapshot leave one row and one settled effect", (await rows()).length === 1 && same.some((r) => r.ok)
    && (await control.effects()).filter((e) => e.kind === EFFECT.PUBLISH).map((e) => [e.state, e.created].join()).join() === "done,true", { same, effects: await control.effects() });

  // One publication passes the check and stops before D1 while others race the quiesce.
  let release; const hold = {}; hold.released = new Promise((r) => { release = r; });
  const reached = new Promise((r) => { hold.reached = r; });
  const paused = publish(2, control, hold);
  await reached;
  const [raced, closing] = await Promise.all([Promise.all([3, 4, 5, 6].map((n) => publish(n))), quiesce(control, { by: "o", at: AT })]);
  const journal = new Set((await control.effects()).filter((e) => e.kind === EFFECT.PUBLISH && e.created).map((e) => e.ref));
  check("publish: every row that raced the quiesce is on record, and each refusal wrote nothing", closing.ok && (await rows()).every((r) => journal.has(r.ref))
    && raced.every((r, i) => r.ok === journal.has(`snapshot:${i + 3}`)), raced);
  check("publish: refused once quiesced", (await publish(7)).error === "not_open:quiesced");
  const restoredRefs = (await rows()).map((r) => r.ref), stuck = await drain(control, { decide: async () => "cancel", at: AT });
  check("drain: finds the paused publication", stuck.unresolved.length === 1 && stuck.unresolved[0].writer.startsWith("publish:"), stuck);
  await rotate(control, { restoreId: "r", at: AT });
  release();
  const late = await paused, gaps = await publicationGaps(control, { rows: await rows(), restoredRefs, write_fence: { generation: 2, state: "closed" } });
  check("late publication: reported as not current, and named as stale", late.ok && late.current === false && gaps.stale.map((s) => `${s.ref}:${s.generation}`).join() === "snapshot:2:1" && !gaps.unexplained.length, { late, gaps });
  const rec = await reconcile({ rows: [], restoredRefs: [], currentGeneration: 2, inventory: { complete: true }, release: { generation: 1, refs: [] }, publications: gaps, verify: async () => "ok", at: AT });
  check("late publication: reconciliation does not pass while it is in D1", !rec.ok && rec.problems.map((p) => p.kind).join() === "stale_publication", rec);
  await rt.mf.dispose();
}

/* ---------- the real tables: a write that outlives a whole recovery (migration 0090) ---------- */
{
  const rt = await boot(path.join(TMP, "write-fence")), control = rt.control("publication"), { db } = rt;
  await H.applyMigrations(db, H.migrationFiles());
  const world = await cohortWorld(), universe = await readUniverse(world.db, { at: T, knownAt: PUB });
  const build = async (size) => buildSnapshot(assembleCohort(universe, { ...world.options, size }).input);
  const first = await build(25), corrected = await build(24);
  let resume, arrived; const open = new Promise((r) => { resume = r; }), reached = new Promise((r) => { arrived = r; });
  const stalled = { prepare: (sql) => db.prepare(sql), batch: async (x) => { arrived(); await open; return db.batch(x); } };
  // The observations were never copied here, so the reconciliation of cited rows is off.
  const write = (d, b, generation, restates) => {
    const o = { now: AT, reconcile: false, guard: (id) => [permitStatement(d, id, { generation, now: AT })] };
    return (restates ? restateSnapshot(d, restates, b, { ...o, now: b2, note: "test correction" }) : persistSnapshot(d, b, o)).then((v) => v, (e) => ({ refused: refusedByWriteFence(e), message: e.message }));
  };
  const b2 = "2026-12-23T01:00:00Z", states = async () => (await db.prepare("SELECT status FROM rank_snapshots ORDER BY revision").all()).results.map((r) => r.status).join();
  const n = async (t) => (await db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).first()).n;
  check("D1: no copy of the record yet, so a permitted write is refused", (await write(db, first, 1)).refused === true && await n("rank_snapshots") === 0);
  await control.initialise({ by: "o", at: AT });
  const one = await syncWriteFence(db, control, { now: AT });
  const p1 = await write(db, first, 1);
  check("D1: generation 1 is copied and publishes", one.ok && p1.result === "applied" && await states() === "published", { one, p1 });
  const late = write(stalled, corrected, 1, p1.snapshot_id);
  await reached;
  await quiesce(control, { by: "o", at: AT }); await drain(control, { decide: async () => "cancel", at: AT }); await rotate(control, { restoreId: "r", at: AT });
  const closed = await syncWriteFence(db, control, { now: AT });
  const shut = await write(db, corrected, 2, p1.snapshot_id);
  check("D1: while the restore is checked, the new generation cannot write either", closed.state === "closed" && shut.refused === true, shut);
  const g = { lost: [], stale: [], unexplained: [], write_fence: await readWriteFence(db) };
  const rec = await reconcile({ rows: [], restoredRefs: [], currentGeneration: 2, inventory: { complete: true }, release: { generation: 1, refs: [] }, publications: g, verify: async () => "ok", at: AT });
  const re = await reopen(control, { generation: 2, reconciliation: rec, approval: { approver: "test-owner", digest: rec.digest }, at: AT });
  await syncWriteFence(db, control, { now: AT });
  resume();
  const l = await late;
  check("D1: a correction paused through the whole recovery is refused, and the batch rolls back", re.ok && l.refused === true && await states() === "published" && await n("publication_permits") === 1, { l, s: await states() });
  const redo = await write(db, corrected, 2, p1.snapshot_id);
  check("D1: the same correction is written by the new generation", redo.result === "applied" && await states() === "restated,published", redo);
  await rt.mf.dispose();
}

/* ---------- the dated record ---------- */
const record = {
  $comment: "Recovery drill (#755) on local workerd: a real Durable Object, D1, R2 and KV under Miniflare. LOCAL SIMULATION, not a remote restore. Regenerate with UPDATE_REHEARSAL=1 node test/workerd-recovery-fence.mjs.",
  issue: 755, date: "2026-12-23", kind: "local_simulation", remote_restore: false,
  runs: runs.map((r, i) => ({
    run: i + 1, checks_passed: Object.values(r.ok).filter((v) => v === true).length, checks_total: Object.keys(r.ok).length,
    evidence_reads: { correct: r.reads[1], absent: r.reads[2], altered: r.reads[3], expired: r.reads[4] },
    reconciliation_before_repair: r.first, reconciliation_digest: r.record.digest, unresolved_effects: r.unresolved,
    data_loss: { writes: r.gaps.lost_writes.length, tombstones: r.gaps.lost_tombstones.length, unknown_outcomes: r.gaps.unknown_outcomes.length },
    timings_ms: "printed at run time, not committed (machine-dependent)",
  })),
  exclusions: ["no production binding for the control record exists", "no remote D1 restore (Time Travel) was run", "timings are local and are not recovery targets"],
};
for (const r of runs) console.log(`  timings (ms): ${JSON.stringify(r.timings)}`);
if (process.env.UPDATE_REHEARSAL === "1") fs.writeFileSync(RECORD, JSON.stringify(record, null, 2) + "\n");
const committed = fs.existsSync(RECORD) ? JSON.parse(fs.readFileSync(RECORD, "utf8")) : null;
check("the committed record matches this run", JSON.stringify(committed) === JSON.stringify(record), committed ? "differs" : "missing");

fs.rmSync(TMP, { recursive: true, force: true });
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
