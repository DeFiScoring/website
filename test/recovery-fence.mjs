// #755: write authority that survives a D1 restore; the fenced recovery drill.
//
// Local simulation only: an in-memory control record (a Durable Object in
// production), the fake R2 bucket and the fake evidence manifest, with the
// real evidence store (worker/lib/evidence-store.js). No production binding,
// no remote restore, no retention change. The drill runs twice; both runs
// must give the same record digest. `UPDATE_REHEARSAL=1` rewrites the dated
// record in docs/rehearsals/.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { putObject, readObject, OBJECT_STATE } from "../worker/lib/evidence-store.js";
import {
  FENCE_STATE, createControlRecord, acquireLease, releaseLease, fencedCommit, quiesce, drain, rotate,
  reconcile, close, reopen, admits, publicationOpen, servable, publicationGaps,
} from "../worker/lib/recovery-fence.js";
import { createFakeR2 } from "./lib/fake-r2.mjs";
import { createFakeEvidenceManifest } from "./lib/fake-evidence-manifest.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RECORD = path.join(root, "docs/rehearsals/2026-12-16-recovery-fence.json");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 600)));
}

const AT = "2026-12-16T00:00:00Z";
const ENV = {
  taxonomy_version: "1", evidence_type: "market_feed", sub_kind: "spot_price", source_id: "synthetic_feed",
  licence_id: "synthetic-v1", licence_class: "synthetic", observed_at: "2026-12-15T23:59:00Z", ingested_at: AT,
  unit: "USD", value: "1", status: "observed", raw_ref: null,
};
const REQ = { url: "https://feed.synthetic.invalid/v1/price?asset=synthetic", method: "GET" };
const body = (n) => `{"asset":"synthetic-${n}","price_usd":"1.000${n}"}`;

/** The manifest the store writes through, stamping the commit generation. */
function stamped(manifest, generation) {
  return { ...manifest, insertIfAbsent: (row) => manifest.insertIfAbsent({ ...row, generation }) };
}
async function write(store, control, lease, n) {
  return fencedCommit(control, lease, ({ generation }) =>
    putObject({ bucket: store.bucket, manifest: stamped(store.manifest, generation) }, { body: body(n), request: REQ, envelope: ENV }, { now: AT }));
}

async function drill() {
  const t0 = performance.now();
  const timings = {};
  const mark = (k) => { timings[k] = Math.round((performance.now() - t0) * 1000) / 1000; };
  const control = createControlRecord();
  const store = { bucket: createFakeR2(), manifest: createFakeEvidenceManifest() };
  const out = { checks: {} };

  // Generation 1: writer A commits e1, e2. Restore point P is taken.
  const A = (await acquireLease(control, "writer-a", { now: AT })).lease;
  await write(store, control, A, 1);
  await write(store, control, A, 2);
  const restorePoint = store.manifest.all();
  const restoredRefs = restorePoint.map((r) => r.ref);
  // After P: A commits e3 (lost by the restore), B takes a lease and pauses
  // between its check and its commit.
  const e3 = await write(store, control, A, 3);
  const B = (await acquireLease(control, "writer-b", { now: AT })).lease;
  const queued = { kind: "rescore", generation: 1 };
  const callback = { kind: "delayed-callback", generation: 1 };
  const kvEntry = { key: "cache:score:synthetic", generation: 1 };
  mark("generation_1_written");

  // Quiesce, drain (A finishes, B is cancelled), restore, rotate.
  out.checks.quiesce = (await quiesce(control, { by: "synthetic-operator", at: AT })).ok;
  out.checks.no_new_lease_when_quiesced = (await acquireLease(control, "writer-c", { now: AT })).ok === false;
  const drained = await drain(control, { decide: async (w) => (w === "writer-a" ? "finished" : "cancel"), at: AT });
  out.unresolved = drained.unresolved;
  mark("drained");
  // The D1 restore: the manifest goes back to P. The bucket is untouched.
  const restored = createFakeEvidenceManifest();
  for (const row of restorePoint) await restored.insertIfAbsent(row);
  store.manifest = restored;
  const rot = await rotate(control, { restoreId: "synthetic-restore-P", at: AT });
  out.checks.rotated_to_2 = rot.ok && rot.record.generation === 2 && rot.record.state === FENCE_STATE.RECONCILING;
  mark("rotated");

  // Stale effects after the fence.
  const bCommit = await write(store, control, B, 4);
  out.checks.paused_writer_refused = bCommit.ok === false && bCommit.error === "stale_generation";
  const aLate = await write(store, control, A, 5);
  out.checks.stale_lease_refused = aLate.ok === false;
  out.checks.queued_work_dropped = !(await admits(control, queued));
  out.checks.delayed_callback_dropped = !(await admits(control, callback));
  out.checks.kv_entry_ignored = !(await admits(control, kvEntry));
  out.checks.publication_closed_while_reconciling = !(await publicationOpen(control));
  // The window the guard cannot close: B bypasses the guard and commits a
  // row stamped with its old generation straight into the restored D1.
  await putObject({ bucket: store.bucket, manifest: stamped(store.manifest, 1) }, { body: body(6), request: REQ, envelope: ENV }, { now: AT });
  mark("stale_effects");

  // Reconcile, approve, reopen.
  const rec = await reconcile({
    rows: store.manifest.all(), restoredRefs, currentGeneration: 2,
    inventory: { complete: true }, release: { generation: 1, refs: restoredRefs }, publications: await publicationGaps(control, { rows: [], restoredRefs: [], write_fence: { generation: 2, state: "closed" } }),
    verify: async (ref) => (await readObject(store, ref)).state, at: AT,
  });
  out.reconciliation = rec;
  out.checks.reopen_without_approval_refused = (await reopen(control, { generation: 2, reconciliation: rec, approval: null, at: AT })).ok === false;
  out.checks.reopen_with_wrong_digest_refused = (await reopen(control, { generation: 2, reconciliation: rec, approval: { approver: "synthetic-owner", digest: "sha256:00" }, at: AT })).ok === false;
  const re = await reopen(control, { generation: 2, reconciliation: rec, approval: { approver: "synthetic-owner", digest: rec.digest }, at: AT });
  out.checks.reopened = re.ok && re.record.state === FENCE_STATE.OPEN;
  mark("reopened");

  // After reopening: a new lease writes under generation 2; the stale row is never served.
  const C = (await acquireLease(control, "writer-c", { now: AT })).lease;
  const c = await write(store, control, C, 7);
  const rows = store.manifest.all();
  const ctx = { restoredRefs, currentGeneration: 2 };
  out.checks.new_generation_writes = c.ok && c.generation === 2;
  out.checks.stale_row_not_servable = rows.filter((r) => !servable(r, ctx)).map((r) => r.ref).join() === rec.quarantined.map((q) => q.ref).join();
  out.checks.restored_and_new_rows_servable = rows.filter((r) => servable(r, ctx)).length === restoredRefs.length + 1;
  out.checks.unreferenced_object_kept = store.bucket.keys().includes(e3.ok ? (await readKey(e3)) : "");
  out.data_loss = [{ what: "manifest row for e3 (committed after the restore point)", bytes_kept_in_bucket: out.checks.unreferenced_object_kept }];
  await releaseLease(control, "writer-c");
  mark("done");
  out.timings_ms = timings;
  out.history = (await control.get()).history.map((h) => h.step);
  return out;

  async function readKey() {
    // e3's key: content-addressed; recompute from the bucket listing by body.
    const want = body(3);
    for (const k of store.bucket.keys()) if (store.bucket.rawText(k) === want) return k;
    return "";
  }
}

const runs = [await drill(), await drill()];
for (const [i, r] of runs.entries()) {
  for (const [k, v] of Object.entries(r.checks)) check(`run ${i + 1}: ${k.replace(/_/g, " ")}`, v === true, { k, v });
  check(`run ${i + 1}: reconciliation passes with the stale writer's row quarantined`,
    r.reconciliation.ok && r.reconciliation.quarantined.length === 1 && r.reconciliation.quarantined[0].reason === "stale_writer_after_restore_point", r.reconciliation);
  check(`run ${i + 1}: the cancelled writer is recorded as an unresolved effect`, r.unresolved.length === 1 && r.unresolved[0].writer === "writer-b", r.unresolved);
  check(`run ${i + 1}: steps in order quiesce, drain, rotate, reopen`, r.history.join() === "quiesce,drain,rotate,reopen", r.history);
}
check("the two runs give the same reconciliation digest", runs[0].reconciliation.digest === runs[1].reconciliation.digest,
  runs.map((r) => r.reconciliation.digest));

/* ---------- publication stays closed ---------- */
{
  const verify = async () => "ok";
  const base = { rows: [{ ref: "sha256:a", generation: 1 }], restoredRefs: ["sha256:a"], currentGeneration: 2, publications: { lost: [], stale: [], unexplained: [], write_fence: { generation: 2, state: "closed" } }, verify, at: AT };
  const partial = await reconcile({ ...base, inventory: { complete: false }, release: { generation: 1, refs: ["sha256:a"] } });
  check("partial bucket inventory: reconciliation fails", !partial.ok && partial.problems.some((p) => p.kind === "partial_inventory"), partial);
  const contra = await reconcile({ ...base, inventory: { complete: true }, release: { generation: 1, refs: ["sha256:a", "sha256:zz"] } });
  check("contradictory release manifest (a ref the restore point lacks): fails", !contra.ok && contra.problems.some((p) => p.kind === "release_ref_not_in_restore_point"), contra);
  const later = await reconcile({ ...base, inventory: { complete: true }, release: { generation: 2, refs: ["sha256:a"] } });
  check("release manifest from a later generation: fails", !later.ok && later.problems.some((p) => p.kind === "release_from_a_later_generation"), later);
  const noRel = await reconcile({ ...base, inventory: { complete: true }, release: null });
  check("missing release manifest: fails", !noRel.ok, noRel);
  const missing = await reconcile({ ...base, verify: async () => "missing", inventory: { complete: true }, release: { generation: 1, refs: ["sha256:a"] } });
  check("restored row whose bytes are missing: fails (evidence_missing)", !missing.ok && missing.problems.some((p) => p.kind === "evidence_missing"), missing);

  const control = createControlRecord();
  await quiesce(control, { by: "x", at: AT });
  await rotate(control, { restoreId: "r", at: AT });
  check("a failing reconciliation cannot reopen, even with approval naming its digest",
    (await reopen(control, { generation: 2, reconciliation: partial, approval: { approver: "o", digest: partial.digest }, at: AT })).ok === false);
  await close(control, { reason: "partial_inventory", at: AT });
  check("closed: publication is closed", !(await publicationOpen(control)));
  const good = await reconcile({ ...base, inventory: { complete: true }, release: { generation: 1, refs: ["sha256:a"] } });
  check("closed: reopening needs the rotated generation", (await reopen(control, { generation: 1, reconciliation: good, approval: { approver: "o", digest: good.digest }, at: AT })).ok === false);
  check("closed: a later passing reconciliation with approval reopens the new generation",
    (await reopen(control, { generation: 2, reconciliation: good, approval: { approver: "o", digest: good.digest }, at: AT })).ok === true && await publicationOpen(control));

  // Closed while writers were at work: the pause may outlast the reopening.
  for (const start of ["open", "quiesced"]) {
    const c = createControlRecord();
    const paused = (await acquireLease(c, "w", { now: AT })).lease;
    if (start === "quiesced") await quiesce(c, { by: "x", at: AT });
    await close(c, { reason: "contradiction", at: AT });
    const early = await reopen(c, { generation: 1, reconciliation: good, approval: { approver: "o", digest: good.digest }, at: AT });
    check(`closed while ${start}: the generation of the paused writer never reopens`, early.ok === false && early.error === "generation_mismatch", early);
    await close(c, { reason: "again", at: AT });
    check(`closed while ${start}: closing twice keeps the generation, so an approval under way still holds`, (await c.get()).generation === 2);
    const again = await reopen(c, { generation: 2, reconciliation: good, approval: { approver: "o", digest: good.digest }, at: AT });
    await acquireLease(c, "w", { now: AT });
    let wrote = false;
    const old = await fencedCommit(c, paused, async () => { wrote = true; });
    check(`closed while ${start}: after the reopening the paused writer cannot commit, even when its name writes again`, again.ok === true && old.ok === false && !wrote, { again, old });
  }

  const lost = createControlRecord();
  const lease = (await acquireLease(lost, "w", { now: AT })).lease;
  lost.setAvailable(false);
  check("lost authority: commits are refused", (await fencedCommit(lost, lease, async () => { throw new Error("must not run"); })).error === "authority_unavailable");
  check("lost authority: publication is closed and nothing is admitted", !(await publicationOpen(lost)) && !(await admits(lost, { generation: 1 })));
  check("lost authority: no new lease", (await acquireLease(lost, "w2", { now: AT })).ok === false);

  check("lost authority: quiesce refuses", (await quiesce(lost, { by: "x", at: AT })).error === "authority_unavailable");
  lost.setAvailable(true);
  check("…and the record is unchanged", (await lost.get()).state === FENCE_STATE.OPEN);
  for (const [what, answer] of [["an open record", { ok: true, record: { state: FENCE_STATE.OPEN } }], ["no record", { ok: true }], ["nothing", undefined]]) {
    const q = await quiesce({ ...lost, quiesce: async () => answer }, { by: "x", at: AT });
    check(`quiesce never reports success when the answer holds ${what}`, q.ok === false && q.error === "authority_unavailable", q);
  }

  const busy = createControlRecord();
  await acquireLease(busy, "w", { now: AT });
  await quiesce(busy, { by: "x", at: AT });
  check("rotate refuses while a lease is outstanding (drain first)", (await rotate(busy, { restoreId: "r", at: AT })).error === "leases_outstanding");
}

/* ---------- the dated rehearsal record ---------- */
const record = {
  $comment: "Recovery fence drill (#755). LOCAL SIMULATION, not a remote restore: in-memory control record standing in for a Durable Object, fake R2 bucket and evidence manifest, real evidence store. Regenerate with UPDATE_REHEARSAL=1 node test/recovery-fence.mjs.",
  issue: 755, date: "2026-12-16", kind: "local_simulation", remote_restore: false,
  sequence: ["quiesce", "drain", "restore D1 to the restore point", "rotate", "reconcile", "approve", "reopen"],
  runs: runs.map((r, i) => ({
    run: i + 1,
    checks_passed: Object.values(r.checks).filter((v) => v === true).length, checks_total: Object.keys(r.checks).length,
    reconciliation_digest: r.reconciliation.digest, quarantined: r.reconciliation.quarantined.length,
    unresolved_effects: r.unresolved, data_loss: r.data_loss,
    timings_ms: "recorded at run time, not committed (machine-dependent)",
  })),
  exclusions: [
    "no Durable Object is bound; the control record is the in-memory fixture",
    "no remote D1 restore (Time Travel) was run",
    "the stale-writer window is shown by a deliberate guard bypass, then caught by stamping",
  ],
};
for (const r of runs) console.log(`  timings (ms, run): ${JSON.stringify(r.timings_ms)}`);
if (process.env.UPDATE_REHEARSAL === "1") fs.writeFileSync(RECORD, JSON.stringify(record, null, 2) + "\n");
const committed = fs.existsSync(RECORD) ? JSON.parse(fs.readFileSync(RECORD, "utf8")) : null;
check("the committed rehearsal record matches this run (UPDATE_REHEARSAL=1 to regenerate)",
  committed && JSON.stringify(committed) === JSON.stringify(record), committed ? "differs" : "missing");
check("the record says it is a local simulation, not a remote restore", committed && committed.kind === "local_simulation" && committed.remote_restore === false);

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
if (failed) process.exit(1);
