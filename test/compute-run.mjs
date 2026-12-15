// #529 offline computation runs: manifest, result envelope, append-only state
// machine and verified import, rehearsed end to end with the local runner and
// the in-memory store, offline. Every rejection fixture from the issue must be
// refused with its reason, write nothing and leave the registry untouched.
// SYNTHETIC DATA ONLY.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  requestRun, transition, importResult, issueCompletionCredential, manifestProblems, envelopeProblems,
  findReusable, reuseKey, expireIfPastDeadline, hashBytes, hashOf, REJECTION_REASONS, TRANSITIONS, ComputeRunError,
} from "../worker/lib/compute-run.js";
import { memoryStore, localRunner } from "../scripts/compute/local-runner.mjs";
import { rehearse, fixtureManifest, JOBS } from "../scripts/compute/rehearsal.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail).slice(0, 500)));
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

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
