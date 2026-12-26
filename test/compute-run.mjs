// #529 offline computation runs: manifest, result envelope, append-only state
// machine and verified import, rehearsed end to end with the local runner,
// offline, on the in-memory store and on the D1 store over the real migrations,
// then through the admin import handler. Every rejection fixture from the issue must be
// refused with its reason, write nothing and leave the registry untouched.
// SYNTHETIC DATA ONLY.
import { readFileSync } from "node:fs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  requestRun, transition, importResult, issueCompletionCredential, manifestProblems, envelopeProblems,
  findReusable, reuseKey, expireIfPastDeadline, hashBytes, hashOf, REJECTION_REASONS, TRANSITIONS, ComputeRunError,
} from "../worker/lib/compute-run.js";
import { memoryStore, localRunner } from "../scripts/compute/local-runner.mjs";
import { rehearse, fixtureManifest, JOBS } from "../scripts/compute/rehearsal.mjs";
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { D1, KV } from "./d1.mjs";
import { createFakeR2 } from "./lib/fake-r2.mjs";
import worker from "../worker/index.js";
import { eip191Digest } from "../worker/lib/auth.js";
import { verifyAuditChain } from "../worker/lib/audit.js";
import { evidenceStoreFromEnv } from "../worker/lib/evidence-runtime.js";
import { d1ComputeRunStore } from "../worker/lib/compute-run-d1.js";
import { handleAdminComputeImport } from "../worker/handlers/admin/compute-import.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + (JSON.stringify(detail) ?? "").slice(0, 2500)));
}
const T0 = "2026-12-01T01:00:00Z";
const t = (s) => new Date(Date.parse(T0) + s * 1000).toISOString();

/** Run a fixture up to a delivered result (not imported). */
async function prepared(over = {}, { store = memoryStore(), job } = {}) {
  const { manifest, inputData } = await fixtureManifest({ ...over, ...(job ? { job } : {}) });
  const runner = localRunner(JOBS, { clock: (() => { let i = 10; return () => t(i++); })() });
  await requestRun(store, manifest, t(0));
  await transition(store, manifest.run_id, "dispatched", t(1));
  await runner.submit(manifest, inputData);
  await transition(store, manifest.run_id, "running", t(2));
  const { envelope, content } = await runner.artifacts(manifest.run_id);
  return { store, manifest, envelope, content, runner };
}
const clone = (v) => JSON.parse(JSON.stringify(v));
const nothingWritten = (store) => store._objects.size === 0;

// --- end-to-end rehearsal -------------------------------------------------------------
const R = await rehearse();
{
  check("rehearsal: requested → dispatched → running → succeeded → imported, offline, with the local runner",
    R.result.status === "imported" && R.transitions.map((x) => x.to).join(">") === "requested>dispatched>running>succeeded>imported", R.transitions.map((x) => x.to));
  check("rehearsal: the run is persisted (requested) before dispatch", R.transitions[0].to === "requested" && R.transitions[0].seq === 0 && Date.parse(R.transitions[0].at) < Date.parse(R.transitions[1].at));
  check("rehearsal: outputs written create-only under artifacts/compute/<run_id>/ with their hashes",
    R.store._objects.size === 2 && [...R.store._objects.entries()].every(([k, v]) => k.startsWith("artifacts/compute/run-syn-0001/") && v.sha256 === hashBytes(v.bytes)));
  check("rehearsal: run time and peak memory are recorded in the envelope", R.envelope.measured.run_ms >= 0 && R.envelope.measured.peak_memory_mb > 0, R.envelope.measured);
  check("rehearsal: the import publishes nothing and names #185 change control as the next step", R.result.publishes === false && /#185/.test(R.result.next));
  check("rehearsal: the transition log is append-only (rewriting a seq throws)",
    await R.store.appendTransition({ ...R.transitions[1] }).then(() => false, () => true));
  const R2 = await rehearse();
  check("rerunning the deterministic fixture manifest gives identical output hashes",
    canonicalFiles(R.envelope) === canonicalFiles(R2.envelope), [R.envelope.outputs, R2.envelope.outputs]);
}
function canonicalFiles(e) { return JSON.stringify(e.outputs.files.map((f) => [f.path, f.sha256])); }

// --- duplicate completion ----------------------------------------------------------------
{
  const again = await importResult(R.store, R.envelope, { content: R.content, pull: true, now: t(100) });
  check("duplicate completion: a second identical delivery is a no-op (one import, one set of objects)",
    again.status === "duplicate" && R.store._objects.size === 2 && (await R.store.transitions("run-syn-0001")).filter((x) => x.to === "imported").length === 1, again);
  const changed = clone(R.envelope); changed.warnings = ["late redelivery with different content"];
  const conflict = await importResult(R.store, changed, { content: R.content, pull: true, now: t(101) });
  check("duplicate with different content after import is rejected and changes nothing", conflict.status === "rejected" && conflict.reason === "conflicting_duplicate" && R.store._objects.size === 2);
}

// --- rejection fixtures ---------------------------------------------------------------------
async function rejects(label, mutate, reason, opts = {}) {
  const p = await prepared(opts.over, { job: opts.job });
  const env = clone(p.envelope); const content = { ...p.content };
  if (mutate) await mutate(env, content, p);
  const now = opts.now || t(50);
  const r = await importResult(p.store, env, { content, pull: opts.pull ?? true, credential: opts.credential?.(p), now });
  const run = await p.store.getRun(p.manifest.run_id);
  check(`${label}: refused as ${reason}, nothing written, no import`, r.status !== "imported" && r.reason === reason && nothingWritten(p.store) && run.state !== "imported", { r, state: run.state, objects: p.store._objects.size });
  return { r, p };
}
await rejects("output hash mismatch", (e, c) => { c["result.json"] = c["result.json"].replace("historical", "tampered"); }, "output_hash_mismatch");
await rejects("tampered envelope hash for an output", (e) => { e.outputs.files[0].sha256 = "sha256:" + "0".repeat(64); }, "output_hash_mismatch");
await rejects("different model version", (e) => { e.model = { ...e.model, version: "9.9.9" }; }, "model_version_mismatch");
await rejects("wrong environment digest", (e) => { e.environment_digest = "sha256:" + "1".repeat(64); }, "environment_digest_mismatch");
await rejects("different input manifest", (e) => { e.input_manifest_hash = "sha256:" + "2".repeat(64); }, "input_manifest_mismatch");
await rejects("different parameter hash", (e) => { e.params_hash = hashOf({ level: 0.95 }); }, "params_hash_mismatch");
await rejects("truncated output manifest", (e) => { e.outputs.files = e.outputs.files.slice(0, 1); }, "output_manifest_truncated");
await rejects("partial output marked partial", (e) => { e.outputs.partial = true; }, "output_manifest_truncated");
await rejects("output object missing from the delivery", (e, c) => { delete c["summary.txt"]; }, "output_missing");
await rejects("completion for a cancelled run", async (e, c, p) => { await transition(p.store, p.manifest.run_id, "cancelled", t(40)); }, "run_cancelled");
{
  const { r, p } = await rejects("run past its deadline", null, "run_expired", { now: "2026-12-03T00:00:00Z" });
  check("run past its deadline: the run is moved to expired and the result is reported as expired", r.status === "expired" && (await p.store.getRun(p.manifest.run_id)).state === "expired");
}
await rejects("unknown run id", (e) => { e.run_id = "run-unknown"; }, "unknown_run");

// --- completion credential (push path) --------------------------------------------------------
{
  const p = await prepared();
  const tok = await issueCompletionCredential(p.store, p.manifest.run_id, { now: t(3), ttl_ms: 3600e3 });
  check("credential: only its hash is stored", ![...JSON.stringify(await p.store.getCredential(hashBytes(tok)))].join("").includes(tok));
  const bad = clone(p.envelope); bad.environment_digest = "sha256:" + "3".repeat(64);
  const first = await importResult(p.store, bad, { content: p.content, credential: tok, now: t(20) });
  const second = await importResult(p.store, p.envelope, { content: p.content, credential: tok, now: t(21) });
  check("credential: single use — a reused completion credential is refused", first.reason === "environment_digest_mismatch" && second.reason === "credential_reused" && nothingWritten(p.store), [first, second]);
}
{
  const p = await prepared();
  const tok = await issueCompletionCredential(p.store, p.manifest.run_id, { now: t(3), ttl_ms: 1000 });
  const r = await importResult(p.store, p.envelope, { content: p.content, credential: tok, now: t(60) });
  check("credential: an expired completion credential is refused, nothing written", r.reason === "credential_expired" && nothingWritten(p.store), r);
}
{
  const p = await prepared();
  const r1 = await importResult(p.store, p.envelope, { content: p.content, credential: null, now: t(20) });
  const r2 = await importResult(p.store, p.envelope, { content: p.content, credential: "f".repeat(64), now: t(20) });
  check("credential: missing or foreign credential is refused", r1.reason === "credential_missing" && r2.reason === "credential_invalid" && nothingWritten(p.store));
  const tok = await issueCompletionCredential(p.store, p.manifest.run_id, { now: t(3), ttl_ms: 3600e3 });
  const ok = await importResult(p.store, p.envelope, { content: p.content, credential: tok, now: t(22) });
  check("credential: a valid, unused, unexpired credential imports", ok.status === "imported", ok);
}

// --- failed runs, manifest rules, state machine -----------------------------------------------
{
  const p = await prepared({ run_id: "run-syn-fail", idempotency_key: "idem-fail" }, { job: "always-fails" });
  const r = await importResult(p.store, p.envelope, { content: p.content, pull: true, now: t(30) });
  check("a failed run is recorded as failed with its reason and imports nothing", r.status === "recorded_failure" && (await p.store.getRun("run-syn-fail")).state === "failed" && nothingWritten(p.store), r);
}
{
  const { manifest } = await fixtureManifest();
  check("committed fixture manifest has no problems", manifestProblems(manifest).length === 0, manifestProblems(manifest));
  const withSecret = { ...manifest, api_key: "abc" };
  const withWallet = { ...manifest, inputs: [{ ...manifest.inputs[0], ref: "synthetic://holder/0x" + "ab".repeat(20) }] };
  const withAccount = { ...manifest, provider: { account_id: "acct-1" } };
  const privateInput = { ...manifest, inputs: [{ ...manifest.inputs[0], visibility: "restricted" }] };
  check("manifest: a credential field is refused", manifestProblems(withSecret).some((x) => /api_key:forbidden_field/.test(x)));
  check("manifest: a wallet address value is refused", manifestProblems(withWallet).some((x) => /forbidden_value/.test(x)));
  const holds = (v) => manifestProblems({ ...withAccount, account_id: undefined, note: v }).some((x) => /forbidden_value/.test(x));
  check("manifest: Bitcoin addresses are refused, old and new form", ["1" + "A".repeat(33), "3" + "b".repeat(33), "bc1q" + "0l".repeat(19)].every(holds));
  check("manifest: a git revision that starts with 1 or 3 and has no zero is not an address", ["1", "3"].every((d) => !holds(d + "abcdef12345".repeat(4).slice(0, 39))));
  check("envelope: a result with no run time and memory is refused; a failed run may lack them", ["succeeded", "failed"].map((status) => envelopeProblems({ status }).includes("missing_measured")).join() === "true,false");
  check("manifest: an account identifier field is refused", manifestProblems(withAccount).some((x) => /account_id:forbidden_field/.test(x)));
  check("manifest: inputs must be public or synthetic", manifestProblems(privateInput).some((x) => /not_public_or_synthetic/.test(x)));
  const store = memoryStore();
  const a = await requestRun(store, manifest, t(0));
  const b = await requestRun(store, manifest, t(5));
  check("idempotency: the same key and manifest return the stored run", a.created && !b.created && store._runs.size === 1);
  const c = await requestRun(store, { ...manifest, seed: 8 }, t(6)).then(() => null, (e) => e.code);
  check("idempotency: the same key with a different manifest is refused", c === "idempotency_conflict");
  const ill = await transition(store, manifest.run_id, "imported", t(7)).then(() => null, (e) => e.code);
  check("state machine: requested → imported is an illegal transition", ill === "illegal_transition");
  check("state machine: terminal states have no outgoing transitions", ["imported", "rejected", "failed", "cancelled", "expired"].every((s) => TRANSITIONS[s].length === 0));
  const exp = await expireIfPastDeadline(store, manifest.run_id, "2026-12-05T00:00:00Z");
  check("state machine: a requested run past its deadline expires", exp.state === "expired");
}
check("envelope: a malformed envelope is refused before any lookup", envelopeProblems({ schema: "x" }).length > 0);
check("rejection reasons are a closed set and every fixture reason is in it",
  ["output_hash_mismatch", "model_version_mismatch", "environment_digest_mismatch", "output_manifest_truncated", "run_cancelled", "run_expired", "credential_reused", "credential_expired", "conflicting_duplicate"].every((x) => REJECTION_REASONS.includes(x)));
check("the contract page names every declared rejection reason",
  REJECTION_REASONS.every((x) => readFileSync(new URL("../docs/data-contracts/compute-run.md", import.meta.url), "utf8").includes("`" + x + "`")),
  REJECTION_REASONS.filter((x) => !readFileSync(new URL("../docs/data-contracts/compute-run.md", import.meta.url), "utf8").includes("`" + x + "`")));

// --- reuse rule ----------------------------------------------------------------------------------
{
  const { manifest } = await fixtureManifest();
  const same = await findReusable(R.store, { ...manifest, run_id: "run-syn-0002", idempotency_key: "idem-2" });
  check("reuse: an identical deterministic manifest reuses the imported result", same?.run_id === "run-syn-0001");
  const laterAsOf = { ...manifest, inputs: [{ ...manifest.inputs[0], as_of: "2026-12-02T00:00:00Z" }] };
  check("reuse: never across as-of times", (await findReusable(R.store, laterAsOf)) === null && reuseKey(laterAsOf) !== reuseKey(manifest));
  check("reuse: never with a different parameter hash or horizon",
    (await findReusable(R.store, { ...manifest, params_hash: hashOf({ level: 0.95 }) })) === null && (await findReusable(R.store, { ...manifest, horizon: "10d" })) === null);
  check("reuse: a non-deterministic manifest is never reused", (await findReusable(R.store, { ...manifest, deterministic: false })) === null);
}

// --- active models and snapshots unchanged ---------------------------------------------------------
{
  const src = fs.readFileSync(path.join(root, "worker/lib/compute-run.js"), "utf8");
  const imports = [...src.matchAll(/^import .* from '([^']+)';$/gm)].map((m) => m[1]);
  const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "").replace(/'[^'\n]*'/g, "''");
  check("import cannot change an active model version or published snapshot: compute-run.js imports only hashing and issues no SQL",
    imports.every((m) => m.startsWith("@noble/hashes/")) && !/\b(prepare|INSERT|UPDATE|DELETE|model_versions|snapshots?)\b/i.test(code), { imports });
  const storeMethods = Object.keys(memoryStore()).filter((k) => !k.startsWith("_")).sort();
  check("the store interface has no registry or snapshot method", storeMethods.every((k) => !/registry|snapshot|model|activate|promote/i.test(k)), storeMethods);
  check("import result never claims publication", R.result.publishes === false);
}

// --- the D1 store: same cases, same answers, on the real migrations (0044) ----------------------------
globalThis.fetch = async () => { throw new Error("network disabled"); };
function d1Env() {
  const r2 = createFakeR2();
  // R2's create-only precondition, which the shim does not implement.
  const put = r2.put;
  r2.put = async (k, v, o) => ((await r2.head(k)) ? null : put(k, v, o));
  const env = { HEALTH_DB: new D1("./migrations"), EVIDENCE_BUCKET: r2 };
  return { env, r2, db: env.HEALTH_DB, store: d1ComputeRunStore(env.HEALTH_DB, { evidence: evidenceStoreFromEnv(env), now: () => t(0) }) };
}
const rows = async (db, sql, ...b) => (await db.prepare(sql).bind(...b).all()).results;
const TABLES = ["compute_runs", "compute_run_transitions", "compute_run_credentials", "compute_run_outputs", "compute_run_rejections", "evidence_objects"];
const dump = async (db) => JSON.stringify(await Promise.all(TABLES.map((x) => rows(db, `SELECT * FROM ${x}`))));
const boom = (p) => p.then(() => null, (e) => e.code || String(e.message));
{
  const zero = "sha256:" + "0".repeat(64);
  const cases = {
    "identical result": [],
    "output hash mismatch": [(e, c) => { c["result.json"] += " "; }],
    "different model version": [(e) => { e.model = { ...e.model, version: "9.9.9" }; }],
    "wrong environment digest": [(e) => { e.environment_digest = zero; }],
    "different input manifest": [(e) => { e.input_manifest_hash = zero; }],
    "different parameter hash": [(e) => { e.params_hash = zero; }],
    "truncated output manifest": [(e) => { e.outputs.files.pop(); }],
    "missing output": [(e, c) => { delete c["summary.txt"]; }],
    "cancelled run": [(e, c, p) => transition(p.store, p.manifest.run_id, "cancelled", t(40))],
    "past its deadline": [null, "2026-12-03T00:00:00Z"],
    "failed run": [(e) => { e.status = "failed"; e.failure_reason = "synthetic"; }],
    "unknown run": [(e) => { e.run_id = "run-unknown"; }],
  };
  for (const [label, [mutate, now = t(50)]] of Object.entries(cases)) {
    const seen = [];
    for (const kind of ["memory", "d1"]) {
      const d = kind === "d1" ? d1Env() : null;
      const p = await prepared({}, { store: d ? d.store : memoryStore() });
      const e = clone(p.envelope); const c = { ...p.content };
      e.measured = { run_ms: 1, peak_memory_mb: 1 }; e.started_at = e.finished_at = t(10);   // timings differ between two executions
      if (mutate) await mutate(e, c, p);
      const r = await importResult(p.store, e, { content: c, pull: true, now });
      const written = d ? { outputs: (await rows(d.db, "SELECT * FROM compute_run_outputs")).length, objects: d.r2.keys().length, evidence: (await rows(d.db, "SELECT * FROM evidence_objects")).length }
        : { outputs: p.store._objects.size, objects: p.store._objects.size, evidence: p.store._objects.size };
      seen.push({ r, state: (await p.store.getRun(p.manifest.run_id)).state, log: await p.store.transitions(p.manifest.run_id), written });
    }
    check(`d1 = memory: ${label} gives the same result, state, transition log and objects`, JSON.stringify(seen[0]) === JSON.stringify(seen[1]) && (label === "identical result" ? seen[1].written.objects === 2 : seen[1].written.objects === 0), seen);
  }
}
{
  const d = d1Env();
  const before = await rows(d.db, "SELECT (SELECT COUNT(*) FROM model_versions) AS versions, (SELECT COUNT(*) FROM model_promotions) AS promotions, (SELECT COUNT(*) FROM risk_snapshots) AS risk, (SELECT COUNT(*) FROM rank_snapshots) AS ranked");
  const L = await rehearse({ store: d.store });
  check("d1 rehearsal: requested to imported with the local runner, outputs under the evidence store's artifacts/ class",
    L.result.status === "imported" && L.transitions.map((x) => x.to).join(">") === "requested>dispatched>running>succeeded>imported"
      && d.r2.keys().length === 2 && d.r2.keys().every((k) => k.startsWith("artifacts/sha256/")), { log: L.transitions, keys: d.r2.keys() });
  const out = await rows(d.db, "SELECT o.path, o.ref, e.cls FROM compute_run_outputs o JOIN evidence_objects e ON e.ref = o.ref ORDER BY o.path");
  check("d1 rehearsal: each output path maps to the stored object with the declared hash", JSON.stringify(out.map((x) => [x.path, x.ref])) === canonicalFiles(L.envelope) && out.every((x) => x.cls === "artifacts"), out);
  const m = L.transitions.find((x) => x.to === "succeeded").detail.measured;
  check("d1 rehearsal: run time and peak memory are stored per run", m.run_ms >= 0 && m.peak_memory_mb > 0 && L.run.imported_envelope.measured.run_ms === m.run_ms, m);
  check("d1 rehearsal: no model version, promotion or snapshot row changed", JSON.stringify(before) === JSON.stringify(await rows(d.db, "SELECT (SELECT COUNT(*) FROM model_versions) AS versions, (SELECT COUNT(*) FROM model_promotions) AS promotions, (SELECT COUNT(*) FROM risk_snapshots) AS risk, (SELECT COUNT(*) FROM rank_snapshots) AS ranked")));
  const saved = await dump(d.db);
  const again = await importResult(d.store, L.envelope, { content: L.content, pull: true, now: t(100) });
  check("d1: a duplicate completion is a no-op: one import, one set of objects, no row changed", again.status === "duplicate" && (await dump(d.db)) === saved, again);
  check("d1: reuse finds the imported run", (await findReusable(d.store, L.manifest))?.run_id === L.manifest.run_id);

  const refused = [];
  for (const sql of [
    "UPDATE compute_runs SET manifest_json = '{}'", "UPDATE compute_runs SET state = 'running', imported_envelope_hash = NULL, imported_envelope_json = NULL", "DELETE FROM compute_runs",
    "UPDATE compute_run_transitions SET at = 'x'", "DELETE FROM compute_run_transitions", "UPDATE compute_run_outputs SET path = path || 'x'", "DELETE FROM compute_run_outputs",
  ]) refused.push([sql, await boom(d.db.prepare(sql).run())]);
  check("d1: the request, a finished run, the transition log and the outputs cannot be edited or deleted", refused.every(([, e]) => e) && (await dump(d.db)) === saved, refused);

  // Restoring an export inserts every row again, in table order, with the triggers in place.
  const copy = new D1("./migrations");
  copy.db.exec("PRAGMA foreign_keys = OFF;");
  for (const x of TABLES) for (const row of await rows(d.db, `SELECT * FROM ${x}`)) {
    const k = Object.keys(row);
    await copy.prepare(`INSERT INTO ${x} (${k.join(",")}) VALUES (${k.map(() => "?").join(",")})`).bind(...Object.values(row)).run();
  }
  check("d1: an exported database restores row for row", (await dump(copy)) === saved && !(await rows(copy, "PRAGMA foreign_key_check")).length);
}
{
  const d = d1Env(); const p = await prepared({}, { store: d.store });
  const id = p.manifest.run_id;
  const stale = { run_id: id, seq: 3, from: "dispatched", to: "cancelled", at: t(9), detail: null };
  const saved = await dump(d.db);
  check("d1: a writer holding a stale state is refused and writes nothing", (await boom(d.store.appendTransition(stale))) === "state_conflict" && (await dump(d.db)) === saved);
  check("memory: the same stale writer is refused", (await boom((await prepared()).store.appendTransition(stale))) === "state_conflict");

  const tok = await issueCompletionCredential(d.store, id, { now: t(3), ttl_ms: 3600e3 });
  check("d1: the completion credential itself is stored nowhere", !(await dump(d.db)).includes(tok));
  const used = [await d.store.useCredential(hashBytes(tok), t(4)), await d.store.useCredential(hashBytes(tok), t(5))];
  check("d1: only one caller uses a credential", used.join() === "true,false", used);
  check("d1: a used credential cannot be reset or moved", !!(await boom(d.db.prepare("UPDATE compute_run_credentials SET used_at = NULL").run())) && !!(await boom(d.db.prepare("UPDATE compute_run_credentials SET expires_at = '2099-01-01T00:00:00Z'").run())));
  const raced = { ...d.store, getCredential: async (h) => ({ ...(await d.store.getCredential(h)), used_at: null }) };
  const r = await importResult(raced, p.envelope, { content: p.content, credential: tok, now: t(20) });
  check("d1: a delivery that read the credential unused but lost the race is refused as reused", r.reason === "credential_reused" && d.r2.keys().length === 0, r);
}
{
  const d = d1Env(); const { manifest } = await fixtureManifest();
  // Two requests with one key: the loser's first lookup sees nothing, its insert fails.
  let first = true;
  const late = { ...d.store, runByIdempotencyKey: async (k) => (first ? ((first = false), null) : d.store.runByIdempotencyKey(k)) };
  await requestRun(d.store, manifest, t(0));
  const r = await requestRun(late, manifest, t(1));
  check("d1: a concurrent request with the same key gets the stored run, not a second one", !r.created && (await rows(d.db, "SELECT * FROM compute_runs")).length === 1);
  check("d1: a run id already used under another key is refused", (await boom(requestRun(d.store, { ...manifest, idempotency_key: "other" }, t(2)))) === "run_id_exists");
  check("manifest: a run id that would add a path segment is refused", manifestProblems({ ...manifest, run_id: "a/../b" }).includes("run_id_format"));
}
{
  // The bucket fails on the second output: the run waits, and the same result can be delivered again.
  const d = d1Env(); const p = await prepared({}, { store: d.store });
  const put = d.r2.put; let n = 0;
  d.r2.put = async (...a) => { if (++n === 2) throw new Error("injected"); return put(...a); };
  const code = await boom(importResult(d.store, p.envelope, { content: p.content, pull: true, now: t(20) }));
  const mid = (await d.store.getRun(p.manifest.run_id)).state;
  const r = await importResult(d.store, p.envelope, { content: p.content, pull: true, now: t(21) });
  check("d1: a failed object write imports nothing, and redelivery completes it without a second copy",
    code === "artifact_write_failed" && mid === "succeeded" && r.status === "imported" && d.r2.keys().length === 2 && [...d.r2.putCount.values()].every((x) => x === 1), { code, mid, r });
}
{
  // A credential in the second output is found before the first output is written.
  const d = d1Env(); const p = await prepared({}, { store: d.store });
  const body = JSON.stringify({ source: "https://eth-mainnet.g.alchemy.com/v2/" + "Ab3".repeat(11) });
  const e = clone(p.envelope); const f = e.outputs.files.find((x) => x.path === "summary.txt"); f.sha256 = hashBytes(body);
  const r = await importResult(d.store, e, { content: { ...p.content, "summary.txt": body }, pull: true, now: t(20) });
  check("d1: an output holding a credential refuses the whole result before any write", r.reason === "output_refused_by_store" && d.r2.keys().length === 0 && !(await dump(d.db)).includes("Ab3Ab3"), r);
}
check("envelope: a repeated, absolute or parent output path, or a malformed file entry, is refused",
  [[{ path: "a", sha256: hashBytes("x") }, { path: "a", sha256: hashBytes("x") }], [{ path: "/a", sha256: hashBytes("x") }], [{ path: "a/../b", sha256: hashBytes("x") }], [null], [{ path: "a" }]]
    .every((files) => envelopeProblems({ ...R.envelope, outputs: { declared_count: files.length, files } }).some((x) => x.startsWith("outputs.files["))) && envelopeProblems(null).length > 0);
await rejects("an output named like an object method and not delivered", (e) => { e.outputs.files[0].path = "constructor"; }, "output_missing");

// --- the admin import handler ---------------------------------------------------------------------------
{
  const ORIGIN = "https://defiscoring.com";
  const d = d1Env();
  const env = Object.assign(d.env, { DEFI_CACHE: new KV(), SESSION_HMAC_KEY: "test-session-key", ALLOWED_ORIGINS: ORIGIN, AUDIT_ENV: "test", AUTHZ_MODE: "roles" });
  const key = (n) => new Uint8Array(32).fill(n);
  const req = (p, { cookie, method = "GET", body } = {}) => new Request(ORIGIN + p, {
    method, headers: { origin: ORIGIN, ...(cookie ? { cookie } : {}), ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  async function signIn(n, role) {
    const address = "0x" + Buffer.from(keccak_256(secp256k1.getPublicKey(key(n), false).slice(1))).toString("hex").slice(-40);
    const nonce = await (await worker.fetch(req("/api/auth/nonce?address=" + address), env, { waitUntil() {} })).json();
    const msg = ["defiscoring.com wants you to sign in with your Ethereum account:", nonce.address_checksum, "", "Sign in to DeFi Scoring.", "", "URI: https://defiscoring.com/", "Version: 1",
      "Chain ID: 1", "Nonce: " + nonce.nonce, "Issued At: " + new Date().toISOString().replace(/\.\d{3}Z$/, "Z")].join("\n");
    const s = secp256k1.sign(eip191Digest(msg), key(n));
    const signature = "0x" + Buffer.from(s.toCompactRawBytes()).toString("hex") + (27 + s.recovery).toString(16);
    const r = await worker.fetch(req("/api/auth/verify", { method: "POST", body: { message: msg, signature } }), env, { waitUntil() {} });
    const { id } = await d.db.prepare("SELECT id FROM users WHERE primary_wallet = ?").bind(address).first();
    if (role) await d.db.prepare("INSERT INTO role_assignments (id, principal_id, role_id, scope_json, status, granted_by, granted_at, expires_at, reason) VALUES (?,?,?,NULL,'active','fixture',?,NULL,'fixture')").bind("fx_" + role, id, role, Date.now() - 10).run();
    return (r.headers.get("set-cookie") || "").split(";")[0];
  }
  const publisher = await signIn(21, "model_publisher"), steward = await signIn(22, "data_steward"), owner = await signIn(23, "owner");
  const call = async (cookie, runId, body, { e = env, deps = { now: t(50) }, method = "POST" } = {}) => {
    const r = await handleAdminComputeImport(req(`/api/admin/compute-runs/${runId}/import`, { cookie, method, body: method === "POST" ? body : undefined }), e, runId, deps);
    return { status: r.status, json: await r.json() };
  };
  const audit = () => rows(d.db, "SELECT outcome, action, reason, before_json, after_json, completes_id FROM admin_audit_log WHERE action = 'compute.run.import' ORDER BY chain_seq");
  const p = await prepared({}, { store: d.store });
  const id = p.manifest.run_id;
  const token = () => issueCompletionCredential(d.store, id, { now: t(3), ttl_ms: 3600e3 });
  const good = { envelope: p.envelope, content: p.content, completion_credential: await token(), reason: "import the synthetic rehearsal" };
  const saved = await dump(d.db);

  const denied = [await call(undefined, id, good), await call(steward, id, good), await call(owner, id, good), await call(publisher, id, good, { e: { ...env, AUTHZ_MODE: "legacy" } })];
  check("import route: signed out, another role, the owner role, and legacy authorization are refused", denied.map((x) => x.status).join() === "401,403,403,403", denied);
  const bad = {
    no_bucket: await call(publisher, id, good, { e: { ...env, EVIDENCE_BUCKET: undefined } }),
    method: await call(publisher, id, good, { method: "GET" }),
    other_run: await call(publisher, "run-other", good),
    unknown: await call(publisher, "run-x", { ...good, envelope: { ...p.envelope, run_id: "run-x" } }),
    envelope: await call(publisher, id, { ...good, envelope: { run_id: id } }),
    content: await call(publisher, id, { ...good, content: { "result.json": 5 } }),
    too_large: await call(publisher, id, { ...good, envelope: { ...p.envelope, warnings: ["x".repeat(300 * 1024)] } }),
    credential_text: await call(publisher, id, { ...good, envelope: { ...p.envelope, warnings: ["https://eth-mainnet.g.alchemy.com/v2/" + "Ab3".repeat(11)] } }),
    no_reason: await call(publisher, id, { ...good, reason: "" }),
    step_up: await call(publisher, id, good, { deps: { now: t(50), checkStepUp: async () => ({ required: true, ok: false }) } }),
  };
  check("import route: each malformed or unauthorized delivery is refused with its reason", JSON.stringify(Object.values(bad).map((x) => [x.status, x.json.error])) === JSON.stringify([
    [503, "artifact_store_unavailable"], [405, "method_not_allowed"], [400, "run_id_mismatch"], [404, "unknown_run"], [400, "envelope_invalid"], [400, "content_invalid"], [413, "envelope_too_large"],
    [400, "credential_in_envelope"], [400, bad.no_reason.json.error], [403, "step_up_required"]]) && /reason/.test(bad.no_reason.json.error), bad);
  check("import route: those refusals write no run row, no object, no audit row, and leave the credential unused", (await dump(d.db)) === saved && d.r2.keys().length === 0 && (await audit()).length === 0);

  const nocred = await call(publisher, id, { ...good, completion_credential: undefined });
  check("import route: a session without the completion credential cannot import", nocred.status === 403 && nocred.json.error === "credential_missing" && d.r2.keys().length === 0, nocred);
  const tampered = await call(publisher, id, { ...good, envelope: { ...p.envelope, status: "succeeded", outputs: { ...p.envelope.outputs } }, content: {} , completion_credential: "0".repeat(64) });
  check("import route: a foreign credential is refused", tampered.status === 403 && tampered.json.error === "credential_invalid", tampered);

  const b64 = Buffer.from(p.content["result.json"]).toString("base64");
  const ok = await call(publisher, id, { ...good, content: { ...p.content, "result.json": { base64: b64 } } });
  check("import route: the model publisher imports, text and base64 outputs alike", ok.status === 200 && ok.json.result === "imported" && ok.json.state === "imported" && ok.json.publishes === false && d.r2.keys().length === 2, ok);
  const dup = await call(publisher, id, good);
  check("import route: a duplicate delivery answers duplicate and adds no object", dup.status === 200 && dup.json.result === "duplicate" && d.r2.keys().length === 2, dup);
  const log = await audit(), chain = await rows(d.db, "SELECT * FROM admin_audit_log ORDER BY chain_seq");
  check("import route: every attempt has an intent row and its completion, with the reason and the result",
    log.map((x) => x.outcome).join() === "intent,failed,intent,failed,intent,succeeded,intent,succeeded" && log.every((x) => x.reason === good.reason)
      && JSON.parse(log[5].after_json).result === "imported" && JSON.parse(log[5].after_json).objects === 2 && JSON.parse(log[1].after_json).error === "credential_missing", log);
  check("import route: the audit chain verifies, and no table or audit row holds the completion credential",
    verifyAuditChain(chain).ok === true && !(await dump(d.db)).includes(good.completion_credential) && !JSON.stringify(log).includes(good.completion_credential), verifyAuditChain(chain));

  // Audit store down: nothing is attempted.
  const q = await prepared({ run_id: "run-syn-9", idempotency_key: "idem-9", seed: 9 }, { store: d.store });
  const tok9 = await issueCompletionCredential(d.store, "run-syn-9", { now: t(3), ttl_ms: 3600e3 });
  const pre = await dump(d.db);
  d.db.db.exec("CREATE TRIGGER fixture_audit_down BEFORE INSERT ON admin_audit_log BEGIN SELECT RAISE(ABORT, 'fixture: audit store down'); END;");
  const down = await call(publisher, "run-syn-9", { ...good, envelope: q.envelope, content: q.content, completion_credential: tok9 });
  check("import route: with the audit store down nothing is imported", down.status === 503 && (await dump(d.db)) === pre, down);
  d.db.db.exec("DROP TRIGGER fixture_audit_down");
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
