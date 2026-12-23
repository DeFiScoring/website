/* The intel pipeline end to end (INT-013..INT-020 wired together: #1081, #1085,
 * #1086, #1087, #1088, #1092): a synthetic CI artifact is collected, signed and
 * posted to the real Worker, quarantined, queued, processed and staged as
 * evidence. Then hostile input, replays, duplicates, split artifacts, crashes,
 * lost messages, dead letters, both switches, quota, backpressure, and a
 * backup and restore of the resulting state.
 *
 * Part 1 runs the INT-016 and INT-017 suites on the D1 adapters.
 * Part 2 runs the Worker module in node on the real migrations, with faults.
 * Part 3 runs the bundled Worker in local workerd (D1, R2 and queue emulated).
 *
 * Synthetic data and run-time keys only. No network, no Cloudflare account.
 *   node test/intel-pipeline.mjs
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { D1 } from "./d1.mjs";
import worker from "../tools/intel/worker/index.js";
import { MAX_ASSEMBLED_BYTES, STOPPED_DELAY_S, STRANDED_AFTER_S, queueMetrics } from "../tools/intel/lib/pipeline.mjs";
import * as S from "../tools/intel/lib/d1-stores.mjs";
import { buildRecords } from "../tools/intel/ci/emit.mjs";
import { validateArtifact } from "../tools/intel/ci/schema.mjs";
import { rekey } from "../tools/intel/ci/rekey.mjs";
import { buildIngestBatches, signIngestRequest } from "../tools/intel/lib/collector.mjs";
import { generateSigningKeyPair, memoryNonceStore, signRequest } from "../tools/intel/lib/signature.js";
import { memoryCounterStore } from "../tools/intel/lib/limits.mjs";
import { MemoryR2, createBackup, restoreBackup, sha256 } from "../tools/intel/lib/backup.js";
import { TABLES, quarantineReadable } from "../scripts/intel-backup-rehearsal.mjs";
import { readConfig, miniflareOptions } from "../tools/intel/lib/config.mjs";
import { bundleIntelWorker } from "./fixtures/intel/pipeline/bundle.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MIGRATIONS = path.join(root, "tools/intel/infra/migrations");
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${!ok && detail !== undefined ? `\n        ${JSON.stringify(detail)?.slice(0, 900)}` : ""}`);
}
const logs = [];
const realLog = console.log;
const quiet = async (fn) => { console.log = (l) => logs.push(String(l)); try { return await fn(); } finally { console.log = realLog; } };

// ---------------------------------------------------------------- part 1
console.log("the D1 adapters pass the contracts' own suites");
const suite = (file) => new Promise((resolve) => {
  const p = spawn(process.execPath, ["--no-warnings", path.join(root, "test", file)], { env: { ...process.env, INTEL_STORES: "d1" }, stdio: ["ignore", "pipe", "pipe"] });
  let out = ""; p.stdout.on("data", (d) => { out += d; }); p.stderr.on("data", (d) => { out += d; });
  p.on("close", (code) => resolve({ code, last: out.trim().split("\n").at(-1), fails: out.split("\n").filter((l) => /^FAIL/.test(l)) }));
});
const [queueSuite, quarantineSuite] = await Promise.all([suite("intel-queue.mjs"), suite("intel-quarantine.mjs")]);
check(`INT-017 queue suite on D1: ${queueSuite.last}`, queueSuite.code === 0 && /^(\d+)\/\1 /.test(queueSuite.last), queueSuite);
check(`INT-016 quarantine suite on D1: ${quarantineSuite.last}`, quarantineSuite.code === 0 && /^(\d+)\/\1 /.test(quarantineSuite.last), quarantineSuite);
{
  const db = new D1(MIGRATIONS);
  const run = async (s) => [await s.reserve("a", 100, 50), await s.reserve("a", 100, 60), await s.reserve("a", 200, 99), await s.reserve("a", 300, 100), await s.reserve("a", 400, 299)];
  const want = JSON.stringify([true, false, false, true, false]);
  check("nonces: first use only, reusable once expired; same answers as the in-memory store", JSON.stringify(await run(S.d1NonceStore(db))) === want && JSON.stringify(await run(memoryNonceStore())) === want);
  const race = await Promise.all(Array.from({ length: 20 }, () => S.d1NonceStore(db).reserve("race", 1000, 1)));
  check("nonces: 20 racing uses of one nonce, one wins", race.filter(Boolean).length === 1);
  const k = "q:collector:3600:10";
  const count = async (s) => { await s.add(k, { requests: 1, bytes: 5 }); const a = await s.add(k, { requests: 1, bytes: 7 }); await s.sub(k, { requests: 1, bytes: 7 }); return JSON.stringify([a, await s.get(k), await s.get("q:x:3600:1")]); };
  const [a, b] = [await count(S.d1CounterStore(db)), await count(memoryCounterStore())];
  check("quota counters: add, sub and get answer as the in-memory store does", a === b, { a, b });
  await S.prune(db, 39599);
  check("prune: an open quota window and a live nonce are kept", (await S.d1CounterStore(db).get(k)).requests === 1);
  await S.prune(db, 39600);
  check("prune: expired nonces and windows are removed", (await S.d1CounterStore(db).get(k)).requests === 0 && db.db.prepare("SELECT count(*) n FROM ei_request_nonces").get().n === 0);
}

// ---------------------------------------------------------------- fixtures
const REPO = "example-org/example-repo", HEAD = "a".repeat(40);
const keys = await generateSigningKeyPair(), stranger = await generateSigningKeyPair(), reviewer = await generateSigningKeyPair();
const ringKey = (identity, k) => ({ identity, public_key: k.public_key, not_before: "2026-01-01T00:00:00Z", not_after: "2099-01-01T00:00:00Z", status: "active" });
const KEYRING = JSON.stringify({ "collector-1": ringKey("collector", keys), "reviewer-1": ringKey("reviewer", reviewer) });

const results7 = (tests, message = "boom") => Array.from({ length: tests }, (_, i) => ({ name: `test/t${i}.mjs`, code: 1, signal: null, status: "failed", passed: 1, total: 2, ms: 5, startedAt: Date.parse("2026-12-19T10:00:00Z"), timedOut: false,
  firstFailure: `bad ${message}`, assertions: [{ name: `ok ${i}`, outcome: "passed" }, { name: `bad ${message}`, outcome: "failed" }] }));
const recordsFor = ({ run_id = 7001, tests = 1, message, commit = HEAD } = {}) => {
  const T0 = Date.parse("2026-12-19T10:00:00Z");
  return buildRecords({ results: results7(tests, message), startedAt: T0, finishedAt: T0 + 300000, exitCode: 1,
    provenance: { repository: REPO, commit, ref: "refs/heads/main", event: "push", source_trust: "trusted-default-branch", run_id: String(run_id), run_attempt: 2, job: "worker", workflow: "CI", producer: { name: "defi-test-runner", version: "1.0.0" }, produced_at: "2026-12-19T10:10:00Z" } });
};
const jsonl = (recs) => recs.map((r) => JSON.stringify(r) + "\n").join("");
/** The collector's own batches for an accepted, trusted receipt. */
const batchesFor = (o = {}, id = `b-${o.run_id ?? 7001}`, created_at = "2026-12-19T12:00:00Z") => {
  const r = buildIngestBatches({ state: "accepted", envelope: { trust: "trusted", artifact: { name: "intel-records" }, provenance: { repo: REPO, head_sha: o.commit ?? HEAD, run_id: o.run_id ?? 7001, run_attempt: 2, workflow_path: ".github/workflows/ci.yml" } },
    entries: [{ name: "ci-intel.jsonl", data: Buffer.from(jsonl(recordsFor(o))) }] }, { batch_id: id, created_at });
  if (!r.ok) throw new Error(JSON.stringify(r));
  return r.batches.map((b) => b.body);
};
let nonce = 0;
const signed = async (body, { key = keys, key_id = "collector-1", ts = Math.floor(Date.now() / 1000) } = {}) => signIngestRequest({ body, privateKey: key.privateKey, key_id, timestamp: ts, nonce: "nonce-" + String(++nonce).padStart(22, "0") });
const toRequest = (r) => ["https://ingest.invalid" + r.path, { method: r.method, headers: r.headers, body: r.body }];
/** Edits the batch text (header or records) and leaves everything else valid. */
const edit = (body, fn) => new TextEncoder().encode(fn(new TextDecoder().decode(body)));

class Bucket extends MemoryR2 {
  failPuts = 0;
  async put(key, bytes, opts = {}) {
    if (this.failPuts > 0) { this.failPuts--; throw new Error("r2 unavailable"); }
    if (opts.onlyIf && this.map.has(key)) return null;
    return super.put(key, typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes, opts);
  }
}
class Queue {
  sent = []; failSends = 0; m = { backlogCount: 0, backlogBytes: 0 };
  async send(body) { if (this.failSends > 0) { this.failSends--; throw new Error("queue unavailable"); } this.sent.push(structuredClone(body)); }
  async metrics() { if (this.m === null) throw new Error("no metrics"); return this.m; }
}
function system(over = {}) {
  const d1 = new D1(MIGRATIONS);
  const env = { INTEL_DB: d1, INTEL_QUARANTINE: new Bucket("q"), INTEL_EVIDENCE: new Bucket("e"), INTEL_PROCESSING: new Queue(),
    INTEL_ENVIRONMENT: "intel-local", INTEL_INGEST_ENABLED: "1", INTEL_INGEST_STATE: "enabled", INTEL_COLLECTOR_VERIFY_KEYS: KEYRING, ...over };
  const rows = (sql, ...b) => d1.db.prepare(sql).all(...b);
  return {
    env, d1, rows, q: env.INTEL_PROCESSING,
    async post(body, o) { return this.raw(await signed(body, o)); },
    async raw(req) {
      const res = await quiet(() => worker.fetch(new Request(...toRequest(req)), env));
      return { status: res.status, retry: res.headers.get("retry-after"), body: await res.json() };
    },
    /** Delivers messages; returns each one's settlement. */
    async deliver(bodies = env.INTEL_PROCESSING.sent.splice(0), attempts = 1) {
      const messages = bodies.map((body, i) => { const m = { id: `p${i}`, body, attempts, timestamp: new Date(), acked: 0, retried: [], ack() { m.acked++; }, retry(x) { m.retried.push(x ?? {}); } }; return m; });
      await quiet(() => worker.queue({ messages, queue: "intel-work-queue" }, env));
      return messages.map(({ acked, retried }) => ({ acked, retried }));
    },
    effects: () => rows("SELECT * FROM ei_queue_effects ORDER BY rowid").map((e) => ({ ...e, result: JSON.parse(e.result_json) })),
    evidence: () => rows("SELECT * FROM ei_evidence"),
    /** Moves open work into the past, as if nothing had happened for a while. */
    age(seconds) { d1.db.prepare("UPDATE ei_queue_effects SET updated_at = updated_at - ?, lease_until = lease_until - ? WHERE state IN ('received','retry','processing')").run(seconds * 1000, seconds * 1000); },
  };
}

// ---------------------------------------------------------------- part 2
console.log("one artifact, from collector to staged evidence");
const happy = system();
{
  const [body] = batchesFor();
  const req = await signed(body);
  const r = await happy.raw(req);
  check("a signed batch is accepted, quarantined and queued (202)", r.status === 202 && r.body.processing === "queued" && r.body.records === 8, r);
  check("the quarantine object is content-addressed and its provenance names the verified key", happy.env.INTEL_QUARANTINE.map.has(`quarantine/sha256/${sha256(body)}`) && happy.rows("SELECT collector FROM ei_quarantine_provenance")[0].collector === "collector-1");
  check("nothing is evidence before it is processed", happy.evidence().length === 0 && happy.env.INTEL_EVIDENCE.map.size === 0);
  check("the same signed request again is refused (replay, 401) and stores nothing", (await happy.raw(req)).status === 401 && happy.q.sent.length === 1);
  const [s] = await happy.deliver();
  const e = happy.effects()[0], ev = happy.evidence();
  check("the message is processed and acknowledged once", s.acked === 1 && !s.retried.length && e.state === "done" && e.result.state === "staged", e);
  const text = jsonl(recordsFor());
  check("the evidence object is exactly the INT-007 artifact the run produced, at its own digest", Buffer.from(happy.env.INTEL_EVIDENCE.map.get(`sha256/${sha256(text)}`)?.bytes ?? []).toString() === text && validateArtifact(text).ok);
  check("one evidence row, staged and never admitted, linked to the run's provenance", ev.length === 1 && ev[0].state === "staged" && ev[0].decided_at === null
    && happy.rows("SELECT * FROM ei_provenance").length === 1 && happy.rows("SELECT * FROM ei_provenance")[0].workflow_run_id === 7001 && happy.rows("SELECT * FROM ei_candidates").length === 0, ev);

  const again = await happy.post(body);
  check("the same batch signed afresh: 200, no second object, already done, nothing queued", again.status === 200 && again.body.processing === "done" && happy.q.sent.length === 0, again);
  await happy.deliver([JSON.parse(e.body_json)]);
  check("the same queue message delivered again changes nothing", happy.evidence().length === 1 && happy.effects()[0].attempts === 1 && happy.env.INTEL_EVIDENCE.map.size === 1);
  const [later] = batchesFor({}, "b-later", "2026-12-20T12:00:00Z");
  await happy.post(later); await happy.deliver();
  check("the same artifact collected again under another batch id converges on the same evidence row", happy.evidence().length === 1 && happy.effects().length === 2 && happy.effects().every((x) => x.result.state === "staged"), happy.effects());
  const [other] = batchesFor({ message: "different" }, "b-conflict");
  await happy.post(other); await happy.deliver();
  check("different content under a recorded run, attempt and artifact name is a dead letter, and stores no evidence", happy.effects()[2].state === "dead" && happy.effects()[2].dead_reason === "artifact_rejected" && happy.env.INTEL_EVIDENCE.map.size === 1, happy.effects()[2]);
}

console.log("hostile input");
{
  const s = system();
  const [body] = batchesFor();
  const objects = () => s.env.INTEL_QUARANTINE.map.size;
  check("anonymous request: 401", (await s.raw({ path: "/ingest", method: "POST", headers: { "content-type": "application/x-ndjson" }, body })).status === 401);
  check("another key under the collector's key id: 401", (await s.post(body, { key: stranger })).status === 401);
  check("a reviewer's valid signature may not submit: 403", (await s.raw({ path: "/ingest", method: "POST", body, headers: { "content-length": String(body.byteLength), ...await signRequest({ privateKey: reviewer.privateKey, key_id: "reviewer-1", identity: "reviewer", audience: "intel-ingest", method: "POST", path: "/ingest", query: "", body, content_type: "application/x-ndjson" }) } })).status === 403);
  check("a timestamp an hour old: 401", (await s.post(body, { ts: Math.floor(Date.now() / 1000) - 3600 })).status === 401);
  const tampered = await signed(body); tampered.body = edit(body, (t) => t.replace("boom", "bang"));
  check("a body changed after signing: 401", (await s.raw(tampered)).status === 401);
  check("an unregistered record type: 422", (await s.post(edit(body, (t) => t.replace('"record_type":"ci_run"', '"record_type":"ci_evil"').replace('"record_type":"run"', '"record_type":"evil"')))).status === 422);
  check("a prototype key: 422", (await s.post(edit(body, (t) => t.replace(/\n\{/, '\n{"__proto__":{},')))).status === 422);
  check("bytes that are not JSON: 422", (await s.post(new TextEncoder().encode("\u0000not json\n"))).status === 422);
  const huge = await signed(new Uint8Array(1024 * 1024 + 1).fill(97));
  check("a body over 1 MiB: 413", (await s.raw(huge)).status === 413);
  check("after all of these: no object, no ledger row, no message, no evidence", objects() === 0 && s.effects().length === 0 && s.q.sent.length === 0 && s.evidence().length === 0);

  const secret = "ghp_" + "A1b2C3d4".repeat(5);
  const text = jsonl(recordsFor({ run_id: 7100, message: `token ${secret}` }));
  const leak = buildIngestBatches({ state: "accepted", envelope: { trust: "trusted", artifact: { name: "intel-records" }, provenance: { repo: REPO, head_sha: HEAD, run_id: 7100, run_attempt: 2, workflow_path: ".github/workflows/ci.yml" } }, entries: [{ name: "a.jsonl", data: Buffer.from(text) }] }, { batch_id: "leak", created_at: "2026-12-19T12:00:00Z" });
  check("the collector sends a record with a credential in a name (the server is the one to catch it)", leak.ok, leak);
  {
    const r = await s.post(leak.batches[0].body); await s.deliver();
    const dump = JSON.stringify([s.rows("SELECT * FROM ei_queue_effects"), s.rows("SELECT * FROM ei_queue_dead_letters"), r.body, logs]);
    const stored = [...s.env.INTEL_QUARANTINE.map.values(), ...s.env.INTEL_EVIDENCE.map.values()].map((o) => Buffer.from(o.bytes).toString()).join("");
    check("a credential in a record is never evidence, and is in no object, row, response or log", s.evidence().length === 0 && !dump.includes(secret) && !stored.includes(secret), { r, e: s.effects() });
  }

  // Bytes that got into quarantine without passing the handler: the processor checks again.
  const direct = async (bytes, prov = {}) => {
    const { createQuarantine, r2Objects, defaultQuarantinePolicy } = await import("../tools/intel/lib/quarantine.js");
    const { buildMessage, newMessageId } = await import("../tools/intel/lib/queue.js");
    const q = createQuarantine({ objects: r2Objects(s.env.INTEL_QUARANTINE), manifest: S.d1Manifest(s.d1), authorize: defaultQuarantinePolicy });
    const p = await q.put({ identity: { role: "collector", id: "collector-1" }, bytes, provenance: { repository: REPO, commit: HEAD, workflow: ".github/workflows/ci.yml", run_id: 7001, run_attempt: 2, artifact: "intel-records", collector: "collector-1", ...prov } });
    const m = buildMessage({ message_id: newMessageId(), digest: p.digest, provenance_id: p.provenance_id, producer: "collector-1", enqueued_at: new Date().toISOString() });
    await s.deliver([m]);
    return s.effects().at(-1);
  };
  const dead = (e) => e.state === "dead" && e.dead_reason === "artifact_rejected";
  check("processor: junk bytes in quarantine become a dead letter", dead(await direct(new TextEncoder().encode("{}\n"))));
  check("processor: a header that differs from the recorded provenance is refused", dead(await direct(body, { run_id: 9999 })));
  check("processor: records about another run are refused even with a matching header", dead(await direct(edit(batchesFor({ run_id: 7300 })[0], (t) => t.replace('"source_run_id":7300', '"source_run_id":7301')), { run_id: 7301 })));
  const raw = edit(batchesFor({ run_id: 7400 })[0], (t) => t.replace("boom", secret));
  const staged = s.evidence().length;
  const held = await direct(raw, { run_id: 7400 });
  check("processor: a credential found late holds the artifact in quarantine; no evidence", held.state === "done" && held.result.state === "held" && s.evidence().length === staged, held);
  const [tamper] = batchesFor({ run_id: 7500 });
  await s.post(tamper);
  s.env.INTEL_QUARANTINE.corrupt(`quarantine/sha256/${sha256(tamper)}`, Buffer.from(tamper).map((b, i) => (i === 5 ? b ^ 1 : b)));
  await s.deliver();
  check("processor: a quarantined object changed in storage is refused and recorded as an incident", s.effects().at(-1).state === "dead" && s.evidence().length === staged && s.rows("SELECT * FROM ei_quarantine_incidents").length > 0, s.effects().at(-1));

  const before = s.effects().length;
  const poison = await s.deliver(["{nope", { kind: "artifact.ingested" }, { kind: "smoke", id: "../../x" }, null, 7]);
  check("poison queue messages are isolated as dead letters: acknowledged, no work done", poison.every((m) => m.acked === 1) && s.effects().length === before && s.rows("SELECT * FROM ei_queue_dead_letters WHERE poison = 1").length > 0, poison);
  check("no log line carries a payload value", logs.length > 0 && !logs.some((l) => /boom|example-org|ghp_/.test(l)));
}

console.log("redaction before evidence");
{
  const address = "0x" + "aB12cD34eF".repeat(4);
  const s = system();
  // The address is in assertion names, so ids, keys and occurrences depend on it.
  const [body] = batchesFor({ run_id: 7110, tests: 3, message: `transfer from ${address} reverted` });
  const r = await s.post(body); await s.deliver();
  const stored = [...s.env.INTEL_EVIDENCE.map.values()].map((o) => Buffer.from(o.bytes).toString());
  check("an on-chain address in a record is accepted for redaction, and the artifact is staged", r.body.accepted_redacted > 0 && s.effects()[0].result?.state === "staged" && stored.length === 1, [r, s.effects()[0]]);
  check("the evidence holds the marker, not the address", stored.length === 1 && !stored[0].toLowerCase().includes(address.toLowerCase()) && /\[REDACTED:/.test(stored[0]));
  check("the redacted artifact is still a valid INT-007 artifact, with every record", stored.length === 1 && validateArtifact(stored[0]).ok && stored[0].split("\n").length === new TextDecoder().decode(body).split("\n").length - 1, validateArtifact(stored[0] ?? ""));
  const two = recordsFor({ message: "x", tests: 2 });
  check("rekey leaves records that did not change exactly as they were", JSON.stringify(rekey(two)) === JSON.stringify(two));
  const same = system();
  const twoNames = [`0x${"1".repeat(40)}`, `0x${"2".repeat(40)}`];
  const recs = buildRecords({ results: [{ ...results7(1)[0], total: 2, passed: 2, status: "passed", code: 0, firstFailure: null, assertions: twoNames.map((n) => ({ name: `pays ${n}`, outcome: "passed" })) }], startedAt: Date.parse("2026-12-19T10:00:00Z"), finishedAt: Date.parse("2026-12-19T10:05:00Z"), exitCode: 0, provenance: { repository: REPO, commit: HEAD, ref: "refs/heads/main", event: "push", source_trust: "trusted-default-branch", run_id: "7111", run_attempt: 2, job: "worker", workflow: "CI", producer: { name: "defi-test-runner", version: "1.0.0" }, produced_at: "2026-12-19T10:10:00Z" } });
  const b2 = buildIngestBatches({ state: "accepted", envelope: { trust: "trusted", artifact: { name: "intel-records" }, provenance: { repo: REPO, head_sha: HEAD, run_id: 7111, run_attempt: 2, workflow_path: ".github/workflows/ci.yml" } }, entries: [{ name: "a.jsonl", data: Buffer.from(jsonl(recs)) }] }, { batch_id: "two", created_at: "2026-12-19T12:00:00Z" });
  await same.post(b2.batches[0].body); await same.deliver();
  const text = Buffer.from([...same.env.INTEL_EVIDENCE.map.values()][0]?.bytes ?? []).toString();
  check("two names that become equal are counted as two occurrences", /"occurrence":2/.test(text) && validateArtifact(text).ok, same.effects()[0]);
}

console.log("split artifacts");
{
  const parts = batchesFor({ run_id: 7200, tests: 1500 });
  const whole = jsonl(recordsFor({ run_id: 7200, tests: 1500 }));
  check("a large artifact is sent as several batches", parts.length >= 3, parts.length);
  const s = system();
  for (const p of parts.slice(1)) await s.post(p);
  await s.deliver();
  check("until every part has arrived: waiting, no evidence", s.effects().every((e) => e.result.state === "waiting") && s.evidence().length === 0);
  await s.post(parts[0]); await s.deliver();
  check("the last part joins them in order; the evidence is the whole artifact", s.evidence().length === 1 && s.evidence()[0].artifact_digest === sha256(whole), s.effects().at(-1));
  const p = system();
  for (const x of parts) await p.post(x);
  await quiet(() => Promise.all(p.q.sent.splice(0).map((body) => worker.queue({ messages: [{ id: "p", body, attempts: 1, ack() {}, retry() {} }] }, p.env))));
  check("parts processed at the same time still give one evidence row", p.evidence().length === 1 && p.evidence()[0].artifact_digest === sha256(whole), p.effects().map((e) => [e.state, e.result, e.last_error]));
  const h = system();
  for (const x of parts.slice(0, -1)) await h.post(x);
  await h.post(batchesFor({ run_id: 7200, tests: 1500 }, "b-other", "2026-12-21T00:00:00Z").at(-1));
  await h.deliver();
  check("a part of another collection never completes this one", h.evidence().length === 0 && h.effects().every((e) => e.result.state === "waiting"));
  let reads = 0;
  const e = system(), get = e.env.INTEL_QUARANTINE.get.bind(e.env.INTEL_QUARANTINE);
  e.env.INTEL_QUARANTINE.get = (k) => { reads++; return get(k); };
  for (const x of parts) await e.post(x);
  reads = 0; await e.deliver();
  check("the whole is joined once: work grows with the number of parts, not its square", e.effects().every((x) => x.result.state === "staged") && reads <= 3 * parts.length, { reads, parts: parts.length });

  // An earlier collection whose objects have expired must not matter.
  const old = system();
  for (const x of parts) await old.post(x);
  old.q.sent.length = 0; old.env.INTEL_QUARANTINE.map.clear();
  const fresh = batchesFor({ run_id: 7200, tests: 1500 }, "b-fresh", "2026-12-22T00:00:00Z");
  for (const x of fresh) { await old.post(x); await old.deliver(); }
  check("an earlier collection with expired objects does not disturb a new one", old.evidence().length === 1 && old.rows("SELECT * FROM ei_quarantine_incidents").length === 0 && old.rows("SELECT * FROM ei_queue_dead_letters").length === 0, old.effects().at(-1));

  const x = system();
  await x.post(edit(parts[0], (t) => t.replace(`.1of${parts.length}`, `.${parts.length + 3}of${parts.length}`)));
  for (const y of parts) await x.post(y);
  await x.deliver();
  check("a batch with an impossible part number is refused alone; the real parts are staged", x.effects()[0].state === "dead" && x.evidence().length === 1, x.effects().map((z) => z.state));

  const dup = system();
  for (const y of parts) await dup.post(y);
  await dup.post(edit(parts[0], (t) => t.replace('"duration_ms":5', '"duration_ms":6')));
  await dup.deliver();
  check("two different batches that claim one part are refused; nothing is staged", dup.evidence().length === 0 && dup.effects().some((z) => z.state === "dead"));

  // Put past ingest: one part holds a credential, the part processed is clean.
  const secret = "ghp_" + "A1b2C3d4".repeat(5);
  for (const order of ["held part first", "clean part first"]) {
    const g = system();
    const bodies = [parts[0], edit(parts[1], (t) => t.replace("boom", secret)), ...parts.slice(2)];
    const { createQuarantine, r2Objects, defaultQuarantinePolicy } = await import("../tools/intel/lib/quarantine.js");
    const real = g.env.INTEL_QUARANTINE;
    for (const [i, y] of bodies.entries()) {
      if (i !== 1) { await g.post(y); continue; }
      const m = S.d1Manifest(g.d1), q = createQuarantine({ objects: r2Objects(real), manifest: m, authorize: defaultQuarantinePolicy });
      const h = JSON.parse(new TextDecoder().decode(y).split("\n")[0]);
      const put = await q.put({ identity: { role: "collector", id: "collector-1" }, bytes: y, provenance: { repository: REPO, commit: HEAD, workflow: h.source_workflow, run_id: h.source_run_id, run_attempt: h.source_run_attempt, artifact: h.source_artifact, collector: "collector-1" } });
      const series = g.rows("SELECT series FROM ei_quarantine_parts")[0].series;
      await m.recordPart({ provenance_id: put.provenance_id, digest: put.digest, series, part: 2, total: parts.length });
      const { buildMessage, newMessageId } = await import("../tools/intel/lib/queue.js");
      const msg = buildMessage({ message_id: newMessageId(), digest: put.digest, provenance_id: put.provenance_id, producer: "collector-1", enqueued_at: new Date().toISOString() });
      if (order === "held part first") g.q.sent.unshift(msg);
    }
    await g.deliver();
    check(`a credential in one part holds the whole artifact (${order})`, g.evidence().length === 0 && g.env.INTEL_EVIDENCE.map.size === 0 && g.effects().every((z) => z.result?.state === "held"), g.effects().map((z) => [z.state, z.result]));
  }

  const big = buildIngestBatches({ state: "accepted", envelope: { trust: "trusted", artifact: { name: "intel-records" }, provenance: { repo: REPO, head_sha: HEAD, run_id: 7900, run_attempt: 2, workflow_path: ".github/workflows/ci.yml" } },
    entries: [{ name: "a.jsonl", data: Buffer.from(jsonl(recordsFor({ run_id: 7900, tests: 9000, message: "m".repeat(400) }))) }] }, { batch_id: "big", created_at: "2026-12-19T12:00:00Z" });
  check("an artifact larger than the processor joins is refused by the collector, not accepted and then lost", big.ok === false && big.reason === "too-large" && MAX_ASSEMBLED_BYTES === 16 * 1024 * 1024, big.reason ?? big.batches?.length);
}

console.log("faults and recovery");
{
  const [body] = batchesFor();
  const s = system();
  s.q.failSends = 1;
  const r = await s.post(body);
  check("the queue refuses the send: 503, so the collector sends again", r.status === 503 && r.body.error.code === "store_unavailable", r);
  check("the work is already on record", s.effects()[0]?.state === "received" && s.env.INTEL_QUARANTINE.map.size === 1);
  const r2 = await s.post(body);
  check("sent again: 200, queued, still one unit of work", r2.status === 200 && r2.body.processing === "queued" && s.effects().length === 1 && s.q.sent.length === 1, r2);
  s.q.sent.length = 0; // the platform loses the message
  await s.deliver([]);
  check("a lost message is not re-sent while it is recent", s.q.sent.length === 0);
  s.age(STRANDED_AFTER_S + 1);
  await s.deliver([]);
  check("after two hours the work is sent again from the ledger, once", s.q.sent.length === 1);
  await s.deliver([]);
  check("a second sweep does not send it twice", s.q.sent.length === 1);
  s.env.INTEL_EVIDENCE.failPuts = 1;
  const [d] = await s.deliver();
  check("evidence storage fails: the message is retried later, nothing half-recorded", d.acked === 0 && d.retried[0].delaySeconds > 0 && s.effects()[0].state === "retry" && s.evidence().length === 0 && s.rows("SELECT * FROM ei_artifacts").length === 0, d);
  await s.deliver([JSON.parse(s.effects()[0].body_json)], 2);
  check("the retry completes it", s.effects()[0].state === "done" && s.evidence().length === 1);

  // The Worker dies after storing the object and before the ledger is settled.
  const c = system();
  await c.post(body);
  const real = c.d1.prepare.bind(c.d1);
  const state = { armed: true };
  c.d1.prepare = (sql) => { if (state.armed && /ei_evidence/.test(sql)) throw new Error("crash"); return real(sql); };
  await c.deliver();
  check("a crash after the object is stored leaves the work open", c.effects()[0].state === "retry" && c.env.INTEL_EVIDENCE.map.size === 1 && c.evidence().length === 0);
  state.armed = false;
  await c.deliver([JSON.parse(c.effects()[0].body_json)], 2);
  check("the next delivery converges on one object, one provenance row and one evidence row", c.evidence().length === 1 && c.rows("SELECT * FROM ei_provenance").length === 1 && c.env.INTEL_EVIDENCE.map.size === 1);

  const f = system();
  await f.post(body);
  const msg = f.q.sent.splice(0)[0];
  f.env.INTEL_EVIDENCE.failPuts = 99;
  let last;
  for (let i = 1; i <= 4 && !last?.acked; i++) { [last] = await f.deliver([msg], i); f.waits = (f.waits ?? 0) + (last.retried[0]?.delaySeconds ?? 0); }
  const dl = f.rows("SELECT * FROM ei_queue_dead_letters");
  check("a fault that never clears ends as one recorded dead letter within the platform's 4 deliveries", last.acked === 1 && f.effects()[0].state === "dead" && dl.length === 1 && dl[0].state === "dead", { last, e: f.effects()[0] });
  check("the three attempts span minutes, not seconds", f.waits >= 300, f.waits);
  f.env.INTEL_EVIDENCE.failPuts = 0;
  const r3 = await f.post(body);
  check("a dead unit of work is not revived by sending the batch again; it waits for a reviewer", r3.body.processing === "dead" && f.q.sent.length === 0, r3);
  await f.post(batchesFor({}, "b-recollected", "2026-12-22T00:00:00Z")[0]); await f.deliver();
  check("collecting the artifact again recovers it", f.evidence().length === 1);

  // The dead-letter table fails at the very moment the work is given up.
  const g = system();
  await g.post(body);
  g.env.INTEL_QUARANTINE.map.clear(); // never succeeds
  g.d1.prepare = ((p) => (sql) => { if (/INSERT INTO ei_queue_dead_letters/.test(sql)) throw new Error("d1 unavailable"); return p(sql); })(g.d1.prepare.bind(g.d1));
  await g.deliver();
  delete g.d1.prepare;
  check("a crash between giving up and recording it leaves a dead unit without a record", g.effects()[0].state === "dead" && g.rows("SELECT * FROM ei_queue_dead_letters").length === 0, g.effects()[0]);
  await g.deliver([]);
  check("upkeep writes the missing dead-letter record", g.rows("SELECT * FROM ei_queue_dead_letters WHERE state = 'dead'").length === 1);

  const w = system();
  await w.post(body);
  w.env.INTEL_QUARANTINE.failPuts = 1;
  const mixed = await w.deliver([{ kind: "smoke", id: "s9" }, ...w.q.sent.splice(0)]);
  check("a smoke marker that cannot be written does not hold up real work", mixed[0].retried.length === 1 && w.evidence().length === 1, mixed);

  const t0 = system(); await t0.post(body);
  const row = (await S.d1Ledger(t0.d1).listStranded({ before: "2099-01-01T00:00:00Z", now: "2099-01-01T00:00:00Z" }))[0];
  const claims = [];
  for (let i = 0; i < 3; i++) claims.push(await S.d1Ledger(t0.d1).touch({ effect_key: row.effect_key, updated_at: row.updated_at, at: "2098-01-01T00:00:00Z" }));
  check("a stranded unit is claimed for re-sending by one caller only", claims.join() === "true,false,false", claims);
}

console.log("switches, quota and backpressure");
{
  const [body] = batchesFor();
  for (const [name, over] of [["INTEL_INGEST_ENABLED 0", { INTEL_INGEST_ENABLED: "0" }], ["kill switch stopped", { INTEL_INGEST_STATE: "stopped" }], ["kill switch drain", { INTEL_INGEST_STATE: "drain" }], ["kill switch misspelt", { INTEL_INGEST_STATE: "Enabled" }], ["kill switch missing", { INTEL_INGEST_STATE: undefined }]]) {
    const s = system(over);
    const r = await s.post(body);
    check(`${name}: /ingest is 503 ingest_disabled and touches no store`, r.status === 503 && r.body.error.code === "ingest_disabled" && s.rows("SELECT * FROM ei_request_nonces").length === 0 && s.env.INTEL_QUARANTINE.map.size === 0, r);
  }
  const s = system(); await s.post(body);
  s.env.INTEL_INGEST_STATE = "stopped";
  const [m] = await s.deliver([...s.q.sent]);
  check("stopped: queued work is put back for an hour, unread", m.acked === 0 && m.retried[0].delaySeconds === STOPPED_DELAY_S && s.effects()[0].attempts === 0);
  const [smoke] = await s.deliver([{ kind: "smoke", id: "s1" }]);
  check("stopped: a smoke message still leaves its marker, and nothing else", smoke.acked === 1 && s.env.INTEL_QUARANTINE.map.has("smoke/s1"));
  const long = system(); await long.post(body);
  long.q.sent.length = 0; // a long stop: the platform moved the message to the dead-letter queue
  long.age(STRANDED_AFTER_S + 1);
  await long.deliver([{ kind: "smoke", id: "resume" }]); await long.deliver();
  check("after a long stop, one smoke message is enough to bring the work back", long.effects()[0].state === "done" && long.evidence().length === 1);
  // Quarantined bytes removed by a retention rule before they were processed.
  const gone = system(); await gone.post(body);
  gone.env.INTEL_QUARANTINE.map.clear(); await gone.deliver();
  check("an expired quarantine object ends as a dead letter, not as evidence", gone.effects()[0].state === "dead" && gone.evidence().length === 0, gone.effects()[0]);
  s.env.INTEL_INGEST_STATE = "drain";
  await s.deliver();
  check("drain: submissions are refused but queued work is finished", s.effects()[0].state === "done" && (await s.post(body)).status === 503);

  for (const [name, extra] of [["a production binding", { HEALTH_DB: {} }], ["a production environment name", { INTEL_ENVIRONMENT: "production" }], ["a missing bucket", { INTEL_EVIDENCE: undefined }]]) {
    const x = system(extra);
    const [d] = await x.deliver([{ kind: "smoke", id: "s2" }]);
    check(`the processor refuses to run with ${name}`, d.acked === 0 && d.retried.length === 1 && x.env.INTEL_QUARANTINE.map.size === 0);
    if (name !== "a missing bucket") check(`ingest refuses to run with ${name}`, (await x.post(body)).status === 503);
  }

  const q = system();
  await q.post(body);
  const rows = q.rows("SELECT * FROM ei_quota_counters");
  check("quota counters are kept per identity and in total", rows.some((r) => r.key.startsWith("q:collector")) && rows.some((r) => r.key.startsWith("q:*")), rows);
  q.d1.db.prepare("UPDATE ei_quota_counters SET requests = 1000000000").run();
  const over = await q.post(batchesFor({ run_id: 7600 })[0]);
  check("over quota: 429 with Retry-After, nothing stored", over.status === 429 && Number(over.retry) > 0 && q.env.INTEL_QUARANTINE.map.size === 1, over);

  const b = system();
  b.q.m = { backlogCount: 1e9, backlogBytes: 1, oldestMessageTimestamp: Date.now() };
  const rejected = await b.post(body);
  check("a very deep queue: 503 overloaded with Retry-After", rejected.status === 503 && rejected.body.error.code === "overloaded" && Number(rejected.retry) > 0, rejected);
  b.q.m = null;
  const unknown = await b.post(body);
  check("an unreadable backlog defers: 429 with Retry-After", unknown.status === 429 && Number(unknown.retry) > 0, unknown);
  check("backpressure refuses after authentication only", (await b.post(body, { key: stranger })).status === 401);
  const now = Date.now();
  check("queue metrics: Date and number timestamps agree; an old backlog without one is unknown", (await queueMetrics({ metrics: async () => ({ backlogCount: 1, oldestMessageTimestamp: new Date(now - 5000) }) }, now)).oldest_age_s === 5
    && Number.isNaN((await queueMetrics({ metrics: async () => ({ backlogCount: 1 }) }, now)).oldest_age_s) && (await queueMetrics({}, now)) === null);
}

console.log("backup and restore of the pipeline's state");
{
  const s = happy;
  const target = { db: new DatabaseSync(":memory:"), r2: { quarantine: new Bucket("q2"), evidence: new Bucket("e2") } };
  const b = await createBackup({ db: s.d1.db, r2: { quarantine: s.env.INTEL_QUARANTINE, evidence: s.env.INTEL_EVIDENCE }, tables: TABLES, createdAt: "2026-12-23T00:00:00Z", source: { environment: "intel-local", d1: "intel_local", r2: "intel-local" }, orphans: "error" });
  check("backup of a used system: no error or warning", b.findings.every((f) => f.severity === "info"), b.findings);
  const rep = await restoreBackup(b, { ...target, target: { environment: "intel-local", d1: { name: "intel_local_restore" }, r2: { name: "intel-local-restore" } }, expectedManifestSha256: b.manifest.manifest_sha256 });
  check("restore: every row, object and reference verifies", rep.ok && rep.summary.restored === true, rep.findings);
  check("restore: every quarantined batch can be read again", (await quarantineReadable(target)).ok);
  const r = system({ INTEL_QUARANTINE: target.r2.quarantine, INTEL_EVIDENCE: target.r2.evidence });
  r.d1.db = target.db;
  const [body] = batchesFor();
  const again = await r.post(body);
  check("restored system: a batch processed before the backup is known and not processed again", again.status === 200 && again.body.processing === "done" && r.q.sent.length === 0, again);
  await r.post(batchesFor({ run_id: 7800 })[0]); await r.deliver();
  check("restored system: new work is accepted and staged", r.evidence().length === 2, r.effects().at(-1));
}

// ---------------------------------------------------------------- part 3
console.log("the bundled Worker in local workerd");
{
  const cfg = readConfig(), bundle = await bundleIntelWorker();
  check("the bundle holds only tools/intel files", bundle.inputs.length > 5 && bundle.inputs.every((f) => f.startsWith("tools/intel/")), bundle.inputs);
  const { Miniflare, convertV4MiniflareOptions } = await import(path.join(root, "node_modules/miniflare/dist/src/index.js"));
  const opts = miniflareOptions(cfg, { scriptPath: bundle.scriptPath });
  Object.assign(opts.bindings, { INTEL_INGEST_ENABLED: "1", INTEL_INGEST_STATE: "enabled", INTEL_COLLECTOR_VERIFY_KEYS: KEYRING });
  const mf = new Miniflare(convertV4MiniflareOptions({ cf: false, workers: [opts] }));
  const waitFor = async (fn, ms = 15000) => { const t = Date.now(); for (;;) { const v = await fn(); if (v || Date.now() - t > ms) return v; await new Promise((r) => setTimeout(r, 50)); } };
  try {
    await mf.ready;
    const db = await mf.getD1Database("INTEL_DB", cfg.name);
    const { splitStatements } = await import("./fixtures/intel/pipeline/split-sql.mjs");
    for (const f of fs.readdirSync(MIGRATIONS).filter((x) => x.endsWith(".sql")).sort()) await db.batch(splitStatements(fs.readFileSync(path.join(MIGRATIONS, f), "utf8")).map((x) => db.prepare(x)));
    const post = async (body, o) => { const [u, init] = toRequest(await signed(body, o)); const r = await mf.dispatchFetch(u, init); return { status: r.status, body: await r.json() }; };
    const [body] = batchesFor({ run_id: 8001 });
    const r = await post(body);
    check("workerd: a signed batch is accepted and queued (202)", r.status === 202 && r.body.processing === "queued", r);
    const ev = await waitFor(() => db.prepare("SELECT * FROM ei_evidence").first());
    check("workerd: the queue delivers it and the evidence row is staged", ev?.state === "staged", ev ?? (await db.prepare("SELECT * FROM ei_queue_effects").all()).results);
    const bucket = await mf.getR2Bucket("INTEL_EVIDENCE", cfg.name);
    const text = jsonl(recordsFor({ run_id: 8001 }));
    check("workerd: the evidence object is the artifact, byte for byte", ev && await (await bucket.get(`sha256/${ev.artifact_digest}`))?.text() === text);
    const one = await signed(batchesFor({ run_id: 8002 })[0]);
    const burst = await Promise.all(Array.from({ length: 6 }, async () => { const [u, i] = toRequest(one); return (await mf.dispatchFetch(u, i)).status; }));
    check("workerd: one signed request sent six times at once is accepted once", burst.filter((x) => x === 202).length === 1 && burst.filter((x) => x === 401).length === 5, burst);
    check("workerd: an unknown signer is refused", (await post(body, { key: stranger })).status === 401);
    const settled = await waitFor(async () => (await db.prepare("SELECT count(*) AS n FROM ei_evidence").first()).n === 2);
    check("workerd: the burst gave one more evidence row", settled);
    const q = await mf.getQueueProducer("INTEL_PROCESSING", cfg.name);
    await q.send({ kind: "unknown", id: "u1" });
    check("workerd: a poison message is recorded as a dead letter in D1", await waitFor(() => db.prepare("SELECT dlq_id FROM ei_queue_dead_letters WHERE poison = 1").first()));
  } finally { await mf.dispose(); bundle.dispose(); }
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
