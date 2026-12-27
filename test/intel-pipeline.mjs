/* The intel pipeline end to end (INT-013..INT-020 wired together: #1081, #1085,
 * #1086, #1087, #1088, #1092): a synthetic CI artifact is collected, signed and
 * posted to the real ingest Worker, quarantined, queued, processed by the
 * processor Worker and staged as evidence. Then hostile input, replays, duplicates, split artifacts, crashes,
 * lost messages, dead letters, both switches, quota, backpressure, a taken-over
 * ingest Worker (T17), a reviewer's replay, retention, and a backup and restore
 * of the resulting state.
 *
 * Part 1 runs the INT-016 and INT-017 suites on the D1 adapters.
 * Part 2 runs both Worker modules in node on the real migrations, with faults.
 * Part 3 runs both bundled Workers in local workerd (D1, R2 and queue emulated).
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
import ingestWorker from "../tools/intel/worker/ingest.js";
import { ALLOWED_ENV } from "../tools/intel/lib/ingest.js";
import { MAX_ASSEMBLED_BYTES, STOPPED_DELAY_S, STRANDED_AFTER_S } from "../tools/intel/lib/pipeline.mjs";
import { queueMetrics } from "../tools/intel/lib/ingest-role.mjs";
import { r2CounterStore, r2NonceStore, receiptKey } from "../tools/intel/lib/r2-intake.mjs";
import { loadLog, saveLogs } from "../tools/intel/lib/event-log.mjs";
import { d1Manifest } from "../tools/intel/lib/d1-stores.mjs";
import { SWEEP_EVERY_S } from "../tools/intel/lib/upkeep.mjs";
import { buildMessage, newMessageId } from "../tools/intel/lib/queue.js";
import { provenanceId } from "../tools/intel/lib/quarantine.js";
import * as S from "../tools/intel/lib/d1-stores.mjs";
import { buildRecords } from "../tools/intel/ci/emit.mjs";
import { validateArtifact } from "../tools/intel/ci/schema.mjs";
import { rekey } from "../tools/intel/ci/rekey.mjs";
import { buildIngestBatches, signIngestRequest } from "../tools/intel/lib/collector.mjs";
import { generateSigningKeyPair, signRequest } from "../tools/intel/lib/signature.js";
import { memoryCounterStore } from "../tools/intel/lib/limits.mjs";
import { MemoryR2, createBackup, restoreBackup, sha256 } from "../tools/intel/lib/backup.js";
import { TABLES, quarantineObjects, quarantineReadable } from "../scripts/intel-backup-rehearsal.mjs";
import { INGEST_CONFIG_PATH, readConfig, miniflareOptions } from "../tools/intel/lib/config.mjs";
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
  const k = "q:collector:3600:10";
  const count = async (s) => { await s.add(k, { requests: 1, bytes: 5 }); const a = await s.add(k, { requests: 1, bytes: 7 }); await s.sub(k, { requests: 1, bytes: 7 }); return JSON.stringify([a, await s.get(k), await s.get("q:x:3600:1")]); };
  const [a, b] = [await count(S.d1CounterStore(db)), await count(memoryCounterStore())];
  check("quota counters: add, sub and get answer as the in-memory store does", a === b, { a, b });
  await S.prune(db, 39599);
  check("prune: an open quota window is kept", (await S.d1CounterStore(db).get(k)).requests === 1);
  await S.prune(db, 39600);
  check("prune: an expired window is removed", (await S.d1CounterStore(db).get(k)).requests === 0);
}

console.log("what ingest keeps in the bucket instead of a database");
class Bucket extends MemoryR2 {
  failPuts = 0; pageSize = 1000;
  async put(key, bytes, opts = {}) {
    if (this.failPuts > 0) { this.failPuts--; throw new Error("r2 unavailable"); }
    if (opts.onlyIf && this.map.has(key)) return null;
    const r = await super.put(key, typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes, opts);
    this.map.get(key).uploaded = new Date();
    return r;
  }
  async get(key) {
    const o = await super.get(key);
    return o && { ...o, uploaded: this.map.get(key).uploaded, text: async () => new TextDecoder().decode(await o.arrayBuffer()) };
  }
  async delete(keys) { for (const k of [keys].flat()) this.map.delete(k); }
  async list({ prefix = "", cursor, startAfter = cursor ?? "", limit = 1000 } = {}) {
    const keys = [...this.map.keys()].filter((k) => k.startsWith(prefix) && k > startAfter).sort();
    const page = keys.slice(0, Math.min(limit, this.pageSize)), truncated = page.length < keys.length;
    return { objects: page.map((key) => ({ key, size: this.map.get(key).bytes.length, uploaded: this.map.get(key).uploaded })), truncated, cursor: truncated ? page.at(-1) : undefined };
  }
  /** Keys under a prefix: batches by default, without the ingest Worker's own records. */
  keys(prefix = "quarantine/") { return [...this.map.keys()].filter((k) => k.startsWith(prefix)); }
}
{
  const b = new Bucket("q"); b.pageSize = 7;
  const nonces = r2NonceStore(b);
  const race = await Promise.all(Array.from({ length: 20 }, () => nonces.reserve("key-1:nonce")));
  check("nonces: 20 racing uses of one request id, one wins; another id is free", race.filter(Boolean).length === 1 && await nonces.reserve("key-1:other"));
  // Fifty requests at once against a limit of 20: never more than 20 stay admitted.
  const admitted = await Promise.all(Array.from({ length: 50 }, async () => { const s = r2CounterStore(b); const t = await s.add("q:collector:3600:1", { requests: 1, bytes: 10 }); if (t.requests <= 20) return true; await s.sub("q:collector:3600:1"); return false; }));
  while ((await r2CounterStore(b).get("q:collector:3600:1")).requests < 20) { await r2CounterStore(b).add("q:collector:3600:1", { requests: 1, bytes: 10 }); admitted.push(true); }
  const left = await r2CounterStore(b).get("q:collector:3600:1");
  check("quota: concurrent requests never admit more than the limit, and refused ones are not counted", admitted.filter(Boolean).length <= 20 && left.requests === admitted.filter(Boolean).length && left.bytes === left.requests * 10, { left });
  check("quota: another window is counted separately", (await r2CounterStore(b).get("q:collector:3600:11")).requests === 0);
  b.map.set("quota/q:x:3600:1/garbage", { bytes: new Uint8Array(), uploaded: new Date() });
  check("quota: an entry that cannot be read is an error, not a zero", await r2CounterStore(b).get("q:x:3600:1").then(() => false, () => true));
  check("quota: too many entries to count is an error, not a guess", await r2CounterStore(b, { max_entries: 5 }).get("q:collector:3600:1").then(() => false, () => true));
}

// ---------------------------------------------------------------- fixtures
const REPO = "example-org/example-repo", HEAD = "a".repeat(40);
const keys = await generateSigningKeyPair(), stranger = await generateSigningKeyPair(), reviewer = await generateSigningKeyPair();
const keyDay = (n) => new Date(Date.now() + n * 86400_000).toISOString();
const ringKey = (identity, k) => ({ identity, public_key: k.public_key, not_before: keyDay(-15), not_after: keyDay(15), status: "active" });
const KEYRING = JSON.stringify({ "collector-1": ringKey("collector", keys), "reviewer-1": ringKey("reviewer", reviewer) });

const results7 = (tests, message = "boom") => Array.from({ length: tests }, (_, i) => ({ name: `test/t${i}.mjs`, code: 1, signal: null, status: "failed", passed: 1, total: 2, ms: 5, startedAt: Date.parse("2026-12-19T10:00:00Z"), timedOut: false,
  firstFailure: `bad ${message}`, assertions: [{ name: `ok ${i}`, outcome: "passed" }, { name: `bad ${message}`, outcome: "failed" }] }));
const recordsFor = ({ run_id = 7001, tests = 1, message, commit = HEAD } = {}) => {
  const T0 = Date.parse("2026-12-19T10:00:00Z");
  const recs = buildRecords({ results: results7(tests, "zzplanted"), startedAt: T0, finishedAt: T0 + 300000, exitCode: 1,
    provenance: { repository: REPO, commit, ref: "refs/heads/main", event: "push", source_trust: "trusted-default-branch", run_id: String(run_id), run_attempt: 2, job: "worker", workflow: "CI", producer: { name: "defi-test-runner", version: "1.0.0" }, produced_at: "2026-12-19T10:10:00Z" } });
  // The runner withholds text that looks like a credential (#1083). Put here after it, as an old or
  // taken-over producer would send it, so these tests still show that the server catches it.
  const plant = (v) => (typeof v === "string" ? v.replaceAll("zzplanted", () => message ?? "boom") : v);
  return rekey(recs.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, plant(v)]))));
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
/** The receipt's copy of a signed request, as the ingest Worker writes it. */
const envelopeOf = (r) => ({ query: "", content_type: r.headers["content-type"], headers: Object.fromEntries(Object.entries(r.headers).filter(([k]) => k.startsWith("x-intel-"))) });
/** Edits the batch text (header or records) and leaves everything else valid. */
const edit = (body, fn) => new TextEncoder().encode(fn(new TextDecoder().decode(body)));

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
      // The ingest Worker's own bindings: whatever the test adds, but never the database or the evidence.
      const { INTEL_DB: _d, INTEL_EVIDENCE: _e, INTEL_REVIEWER_TOKEN_HASHES: _r, ...own } = env;
      const res = await quiet(() => ingestWorker.fetch(new Request(...toRequest(req)), own));
      return { status: res.status, retry: res.headers.get("retry-after"), body: await res.json() };
    },
    /** Delivers messages; returns each one's settlement. */
    async deliver(bodies = env.INTEL_PROCESSING.sent.splice(0), attempts = 1) {
      const messages = bodies.map((body, i) => { const m = { id: `p${i}`, body, attempts, timestamp: new Date(), acked: 0, retried: [], ack() { m.acked++; }, retry(x) { m.retried.push(x ?? {}); } }; return m; });
      await quiet(() => worker.queue({ messages, queue: "intel-work-queue" }, env));
      return messages.map(({ acked, retried }) => ({ acked, retried }));
    },
    bucket: env.INTEL_QUARANTINE,
    async review(path, body, token) {
      const text = JSON.stringify(body);
      const res = await quiet(() => worker.fetch(new Request("https://engine.invalid" + path, { method: "POST", body: text, headers: { "content-length": String(text.length), ...(token ? { authorization: `Bearer ${token}` } : {}) } }), env));
      return { status: res.status, body: await res.json() };
    },
    /** What a taken-over ingest Worker can do: any object, any receipt, any message. Everything not given is as the real one writes it. */
    async forge(bytes, { signed = null, row = {}, message = {}, key_id = "collector-1" } = {}) {
      const digest = "sha256:" + sha256(bytes);
      const h = JSON.parse(new TextDecoder().decode(bytes).split("\n")[0]);
      const pid = await provenanceId(digest.slice(7), { repository: h.source_repository, commit: h.source_commit, run_id: String(h.source_run_id), run_attempt: h.source_run_attempt, artifact: h.source_artifact });
      await env.INTEL_QUARANTINE.put(`quarantine/sha256/${digest.slice(7)}`, bytes, { customMetadata: { digest, contract: "1" } });
      await env.INTEL_QUARANTINE.put(receiptKey(digest), JSON.stringify({ v: 1, row: { provenance_id: pid, digest, collector: key_id, ...row }, signed }));
      env.INTEL_PROCESSING.sent.push(buildMessage({ message_id: newMessageId(), digest, provenance_id: pid, producer: key_id, enqueued_at: new Date().toISOString(), ...message }));
      return digest;
    },
    /** Moves every object of a prefix into the past. */
    ageObjects(prefix, seconds) { for (const [k, o] of env.INTEL_QUARANTINE.map) if (k.startsWith(prefix)) o.uploaded = new Date(o.uploaded - seconds * 1000); },
    /** One upkeep run, as if the last one were long ago. */
    async upkeep() { d1.db.prepare("UPDATE ei_upkeep SET last_run_at = last_run_at - ?").run(SWEEP_EVERY_S * 1000 + 1); await this.deliver([]); },
    /** Upkeep two hours after a batch arrived; the receipt keeps its real age for the signature check. */
    async strand() { this.ageObjects("inbox/", STRANDED_AFTER_S + 1); await this.upkeep(); this.ageObjects("inbox/", -STRANDED_AFTER_S - 1); },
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
  check("the quarantine object is content-addressed and its provenance names the verified key", happy.bucket.map.has(`quarantine/sha256/${sha256(body)}`) && JSON.parse(new TextDecoder().decode(happy.bucket.map.get(receiptKey("sha256:" + sha256(body))).bytes)).row.collector === "collector-1");
  check("ingest leaves a receipt and no database row; the processor turns it into rows with the signed request", happy.bucket.keys("inbox/").length === 1 && happy.rows("SELECT * FROM ei_quarantine_objects").length === 0 && happy.effects().length === 0);
  check("nothing is evidence before it is processed", happy.evidence().length === 0 && happy.env.INTEL_EVIDENCE.map.size === 0);
  check("the same signed request again is refused (replay, 401) and stores nothing", (await happy.raw(req)).status === 401 && happy.q.sent.length === 1);
  const [s] = await happy.deliver();
  const e = happy.effects()[0], ev = happy.evidence();
  check("the message is processed and acknowledged once", s.acked === 1 && !s.retried.length && e.state === "done" && e.result.state === "staged", e);
  const prov = happy.rows("SELECT * FROM ei_quarantine_provenance")[0];
  check("the receipt became the manifest rows: verified key, signed digest and signed headers kept; the receipt is gone", prov.collector === "collector-1" && prov.declared_digest === sha256(body) && JSON.parse(prov.signed_json).headers["x-intel-signature"] === req.headers["x-intel-signature"] && happy.bucket.keys("inbox/").length === 0, prov);
  const text = jsonl(recordsFor());
  check("the evidence object is exactly the INT-007 artifact the run produced, at its own digest", Buffer.from(happy.env.INTEL_EVIDENCE.map.get(`sha256/${sha256(text)}`)?.bytes ?? []).toString() === text && validateArtifact(text).ok);
  check("one evidence row, staged and never admitted, linked to the run's provenance", ev.length === 1 && ev[0].state === "staged" && ev[0].decided_at === null
    && happy.rows("SELECT * FROM ei_provenance").length === 1 && happy.rows("SELECT * FROM ei_provenance")[0].workflow_run_id === 7001 && happy.rows("SELECT * FROM ei_candidates").length === 0, ev);

  const again = await happy.post(body);
  check("the same batch signed afresh: 200, no second object", again.status === 200 && again.body.duplicate === true && happy.bucket.keys().length === 1, again);
  await happy.deliver();
  check("and its message changes nothing", happy.evidence().length === 1 && happy.effects().length === 1 && happy.effects()[0].attempts === 1);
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
  const objects = () => s.bucket.keys().length + s.bucket.keys("inbox/").length;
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
    check("the batch, no longer the signed bytes, is held for a reviewer", s.effects()[0].result?.state === "held", s.effects()[0]);
  }

  // Bytes that got into quarantine without passing the handler, but with a real
  // collector signature: the processor checks everything again.
  const direct = async (bytes, o = {}) => {
    await s.forge(bytes, { signed: envelopeOf(await signed(bytes)), ...o });
    await s.deliver();
    return s.effects().at(-1);
  };
  const dead = (e) => e.state === "dead" && e.dead_reason === "artifact_rejected";
  check("processor: junk bytes in quarantine become a dead letter", dead(await direct(edit(batchesFor({ run_id: 7290 })[0], (t) => t.split("\n")[0] + "\n{}\n"))));
  check("processor: a message naming another batch's provenance is refused", dead(await direct(batchesFor({ run_id: 7291 })[0], { message: { provenance_id: "prov_" + "0".repeat(32) } })));
  check("processor: records about another run are refused even with a matching header", dead(await direct(edit(batchesFor({ run_id: 7300 })[0], (t) => t.replace('"source_run_id":7300', '"source_run_id":7301')))));
  const raw = edit(batchesFor({ run_id: 7400 })[0], (t) => t.replace("boom", secret));
  const staged = s.evidence().length;
  const held = await direct(raw);
  check("processor: a credential found late holds the artifact in quarantine; no evidence", held.state === "done" && held.result.state === "held" && s.evidence().length === staged, held);
  {
    const tok = "reviewer-synthetic-token-" + "h".repeat(20), day = (d) => new Date(Date.now() + d * 86400000).toISOString().slice(0, 19) + "Z";
    s.env.INTEL_REVIEWER_TOKEN_HASHES = JSON.stringify({ k: { reviewer: "reviewer-a", sha256: sha256(tok), status: "active", not_before: day(-1), not_after: day(20) } });
    const open = await s.review("/review/open", {}, tok), why = await s.review("/review/held", { digest: "sha256:" + sha256(raw) }, tok);
    check("a reviewer sees both held batches, each with its reason and run", open.status === 200 && open.body.held.total === 2 && open.body.held.rows.map((r) => r.reason).join() === "restricted,restricted" && open.body.held.rows[1].provenance.run_id === "7400", open);
    check("and why: the rule and the field, never the credential", why.status === 200 && why.body.total > 0 && why.body.findings.every((f) => f.detector && f.path && f.line > 1) && !JSON.stringify([why, open]).includes(secret), why);
    check("a batch nobody knows, and a malformed digest, are refused", (await s.review("/review/held", { digest: "sha256:" + "0".repeat(64) }, tok)).status === 409 && (await s.review("/review/held", { digest: "x" }, tok)).status === 400);
    check("without a token neither path answers", (await s.review("/review/open", {})).status === 401 && (await s.review("/review/held", { digest: "sha256:" + sha256(raw) })).status === 401);
    delete s.env.INTEL_REVIEWER_TOKEN_HASHES;
  }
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
  check("the whole is joined once: work grows with the number of parts, not its square", e.evidence().length === 1 && e.effects().at(-1).result.state === "staged" && reads <= 5 * parts.length, { reads, parts: parts.length });

  // An earlier collection whose objects have expired must not matter.
  const old = system();
  for (const x of parts.slice(1)) await old.post(x);
  await old.deliver(); old.env.INTEL_QUARANTINE.map.clear();
  const fresh = batchesFor({ run_id: 7200, tests: 1500 }, "b-fresh", "2026-12-22T00:00:00Z");
  for (const x of fresh) { await old.post(x); await old.deliver(); }
  check("an earlier collection with expired objects does not disturb a new one", old.evidence().length === 1 && old.rows("SELECT * FROM ei_quarantine_incidents").length === 0 && old.rows("SELECT * FROM ei_queue_dead_letters").length === 0, old.effects().at(-1));

  const x = system();
  await x.post(edit(parts[0], (t) => t.replace(`.1of${parts.length}`, `.${parts.length + 3}of${parts.length}`)));
  for (const y of parts) await x.post(y);
  await x.deliver();
  check("a batch with an impossible part number is refused alone; the real parts are staged", x.effects()[0].state === "dead" && x.evidence().length === 1, x.effects().map((z) => z.state));

  const dup = system();
  const rival = edit(parts[0], (t) => t.replace('"duration_ms":5', '"duration_ms":6'));
  for (const y of [parts[0], rival, ...parts.slice(1)]) await dup.post(y);
  await dup.deliver();
  check("two different batches that claim one part are refused; nothing is staged", dup.evidence().length === 0 && dup.effects().some((z) => z.state === "dead"));
  await s.post(rival); await s.deliver();
  check("a second claim on a part of a finished artifact changes nothing", s.evidence().length === 1 && s.effects().at(-1).state === "dead", s.effects().at(-1));

  // Put past ingest: one part holds a credential, the part processed is clean.
  const secret = "ghp_" + "A1b2C3d4".repeat(5);
  for (const order of ["held part first", "clean part first"]) {
    const g = system();
    const bodies = [parts[0], edit(parts[1], (t) => t.replace("boom", secret)), ...parts.slice(2)];
    for (const [i, y] of bodies.entries()) {
      if (i !== 1) { await g.post(y); continue; }
      await g.forge(y, { signed: envelopeOf(await signed(y)) });
      if (order === "held part first") g.q.sent.unshift(g.q.sent.pop());
    }
    await g.deliver();
    check(`a credential in one part holds the whole artifact (${order})`, g.evidence().length === 0 && g.env.INTEL_EVIDENCE.map.size === 0 && g.effects().length === parts.length && g.effects().some((z) => z.result?.state === "held") && g.effects().every((z) => ["held", "waiting"].includes(z.result?.state)), g.effects().map((z) => [z.state, z.result]));
    const at = sha256(bodies[1]), rows = (await d1Manifest(g.env.INTEL_DB).listHeld()).rows, marked = rows.filter((r) => r.provenance.digest !== "sha256:" + at);
    check(`every held part names the one at fault (${order}: ${marked.length} clean part(s) held with it)`, rows.length > 0 && rows.every((r) => r.held_by === "sha256:" + at) && (order === "clean part first" || marked.length > 0), rows);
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
  check("the batch and its receipt are already stored", s.bucket.keys().length === 1 && s.bucket.keys("inbox/").length === 1);
  const r2 = await s.post(body);
  check("sent again: 200, queued, still one unit of work", r2.status === 200 && r2.body.processing === "queued" && s.bucket.keys().length === 1 && s.bucket.keys("inbox/").length === 1 && s.q.sent.length === 1, r2);
  s.q.sent.length = 0; // the platform loses the message
  await s.deliver([]);
  check("a lost message is not re-sent while it is recent", s.q.sent.length === 0);
  s.ageObjects("inbox/", STRANDED_AFTER_S + 1);
  await s.deliver([]);
  check("the bucket is walked at most every ten minutes", s.q.sent.length === 0);
  s.ageObjects("inbox/", -STRANDED_AFTER_S - 1);
  await s.strand();
  check("after two hours the batch is sent again from its receipt, once", s.q.sent.length === 1);
  s.env.INTEL_EVIDENCE.failPuts = 1;
  const [d] = await s.deliver();
  check("evidence storage fails: the message is retried later, nothing half-recorded", d.acked === 0 && d.retried[0]?.delaySeconds > 0 && s.effects()[0].state === "retry" && s.evidence().length === 0 && s.rows("SELECT * FROM ei_artifacts").length === 0, [d, s.effects(), s.rows("SELECT * FROM ei_queue_dead_letters")]);
  await s.deliver([JSON.parse(s.effects()[0].body_json)], 2);
  check("the retry completes it", s.effects()[0].state === "done" && s.evidence().length === 1);

  // The message is lost after the processor has seen it: the ledger sends it again.
  const l = system(); await l.post(body); l.env.INTEL_EVIDENCE.failPuts = 1; await l.deliver();
  l.age(STRANDED_AFTER_S + 1); await l.deliver([]);
  check("work the ledger knows is sent again from the ledger, once", l.q.sent.length === 1);
  await l.deliver([]);
  check("a second sweep does not send it twice", l.q.sent.length === 1);
  await l.deliver([], 1); await l.deliver();
  check("and it completes", l.evidence().length === 1);

  // The Worker dies between recording a batch and deleting its receipt.
  const k = system(); await k.post(body);
  k.bucket.delete = async () => { throw new Error("r2 unavailable"); };
  await k.deliver();
  delete k.bucket.delete;
  check("a receipt that cannot be deleted does not stop the work", k.evidence().length === 1 && k.bucket.keys("inbox/").length === 1);
  k.ageObjects("inbox/", STRANDED_AFTER_S + 1); await k.upkeep();
  check("upkeep removes it, without queueing the work again", k.bucket.keys("inbox/").length === 0 && k.q.sent.length === 0);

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
  await f.post(body); await f.deliver();
  check("a dead unit of work is not revived by sending the batch again; it waits for a reviewer", f.effects().length === 1 && f.effects()[0].state === "dead" && f.evidence().length === 0, f.effects());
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

  const t0 = system(); await t0.post(body); t0.env.INTEL_EVIDENCE.failPuts = 1; await t0.deliver();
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
    check(`${name}: /ingest is 503 ingest_disabled and touches no store`, r.status === 503 && r.body.error.code === "ingest_disabled" && s.bucket.map.size === 0, r);
  }
  const s = system(); await s.post(body);
  s.env.INTEL_INGEST_STATE = "stopped";
  const [m] = await s.deliver([...s.q.sent]);
  check("stopped: queued work is put back for an hour, unread", m.acked === 0 && m.retried[0].delaySeconds === STOPPED_DELAY_S && s.effects().length === 0);
  s.q.sent.length = 0;
  const [smoke] = await s.deliver([{ kind: "smoke", id: "s1" }]);
  check("stopped: a smoke message still leaves its marker, and nothing else", smoke.acked === 1 && s.env.INTEL_QUARANTINE.map.has("smoke/s1"));
  const long = system(); await long.post(body);
  long.q.sent.length = 0; // a long stop: the platform moved the message to the dead-letter queue
  long.ageObjects("inbox/", STRANDED_AFTER_S + 1);
  await long.deliver([{ kind: "smoke", id: "resume" }]);
  long.ageObjects("inbox/", -STRANDED_AFTER_S - 1); await long.deliver();
  check("after a long stop, one smoke message is enough to bring the work back", long.effects()[0].state === "done" && long.evidence().length === 1);
  // Quarantined bytes removed by a retention rule before they were processed.
  const gone = system(); await gone.post(body);
  gone.env.INTEL_QUARANTINE.map.clear(); await gone.deliver();
  check("an expired quarantine object ends as a dead letter, not as evidence", gone.effects()[0].state === "dead" && gone.evidence().length === 0, gone.effects()[0]);
  s.env.INTEL_INGEST_STATE = "drain";
  await s.strand(); await s.deliver();
  check("drain: submissions are refused but queued work is finished", s.effects()[0].state === "done" && (await s.post(body)).status === 503);

  for (const [name, extra] of [["a production binding", { HEALTH_DB: {} }], ["a production environment name", { INTEL_ENVIRONMENT: "production" }], ["a missing bucket", { INTEL_EVIDENCE: undefined }]]) {
    const x = system(extra);
    const [d] = await x.deliver([{ kind: "smoke", id: "s2" }]);
    check(`the processor refuses to run with ${name}`, d.acked === 0 && d.retried.length === 1 && x.bucket.map.size === 0);
    if (name !== "a missing bucket") check(`ingest refuses to run with ${name}`, (await x.post(body)).status === 503);
  }

  const q = system();
  await q.post(body);
  const rows = q.bucket.keys("quota/").map((k) => ({ key: k.slice(6) }));
  check("quota counters are kept per identity and in total", rows.some((r) => r.key.startsWith("q:collector")) && rows.some((r) => r.key.startsWith("q:*")), rows);
  // 256 MiB an hour for the collector, already used by one earlier entry.
  await q.bucket.put(rows.find((x) => x.key.startsWith("q:collector")).key.replace(/^(.*)\/.*/, "quota/$1/268435456-earlier"), "");
  const over = await q.post(batchesFor({ run_id: 7600 })[0]);
  check("over quota: 429 with Retry-After, nothing stored", over.status === 429 && Number(over.retry) > 0 && q.bucket.keys().length === 1 && q.bucket.keys("quota/").length === 3, over);

  // The two Workers' environments: each refuses the other's bindings.
  const env = system().env, { INTEL_DB, INTEL_EVIDENCE, INTEL_REVIEWER_TOKEN_HASHES, ...own } = env;
  const asIngest = async (e) => (await quiet(async () => ingestWorker.fetch(new Request(...toRequest(await signed(body))), e))).status;
  check("ingest runs on the bucket and the queue alone", await asIngest(own) === 202 && Object.keys(own).every((n) => ALLOWED_ENV.includes(n)));
  for (const [n, v] of Object.entries({ INTEL_DB, INTEL_EVIDENCE, INTEL_RELEASES: {}, INTEL_REVIEWER_TOKEN_HASHES: "{}" })) check(`ingest refuses to run with ${n}`, await asIngest({ ...own, [n]: v }) === 503);
  check("ingest refuses to run without its queue", await asIngest({ ...own, INTEL_PROCESSING: undefined }) === 503);
  {
    // Refusals made before the handler is built look like every other answer.
    const lines = [], log = console.log;
    const ask = async (url, e) => { console.log = (l) => lines.push(l); try { return await ingestWorker.fetch(new Request(url, { method: "POST" }), e); } finally { console.log = log; } };
    for (const [name, url, e, status, code, logged] of [
      ["another path", "https://ingest.invalid/other", own, 404, "not_found", "not_found"],
      ["the kill switch", "https://ingest.invalid/ingest", { ...own, INTEL_INGEST_STATE: "stopped" }, 503, "ingest_disabled", "kill_switch"],
      ["a foreign binding", "https://ingest.invalid/ingest", { ...own, INTEL_DB }, 503, "misconfigured", "unexpected_binding"],
    ]) {
      lines.length = 0;
      const res = await ask(url, e), j = await res.json(), l = lines.length === 1 ? JSON.parse(lines[0]) : {};
      check(`ingest Worker, ${name}: ${status} with request id, response headers and one log line that says why`, res.status === status && j.error.code === code && /^[0-9a-f-]{36}$/.test(j.request_id) && res.headers.get("x-request-id") === j.request_id
        && res.headers.get("x-content-type-options") === "nosniff" && res.headers.get("cache-control") === "no-store" && l.event === "ingest.request" && l.request_id === j.request_id && l.status === status && l.code === logged, [res.status, j, lines]);
    }
  }
  check("the processor takes no submissions", (await quiet(async () => worker.fetch(new Request(...toRequest(await signed(body))), env))).status === 404);
  const nokeys = system({ INTEL_COLLECTOR_VERIFY_KEYS: "{" });
  const [waits] = await nokeys.deliver([buildMessage({ message_id: newMessageId(), digest: "sha256:" + "a".repeat(64), provenance_id: "prov_" + "a".repeat(32), producer: "collector-1", enqueued_at: new Date().toISOString() })]);
  check("without readable collector keys the processor puts work back instead of failing it", waits.acked === 0 && waits.retried[0].delaySeconds === STOPPED_DELAY_S && nokeys.effects().length === 0);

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

console.log("a taken-over ingest Worker (T17)");
{
  const [body] = batchesFor({ run_id: 7950 });
  const good = await signed(body), env = envelopeOf(good);
  const lone = async (bytes, o) => { const s = system(); await s.forge(bytes, o); await s.deliver(); return s; };
  const nothing = (s) => s.evidence().length === 0 && s.env.INTEL_EVIDENCE.map.size === 0 && s.rows("SELECT * FROM ei_provenance").length === 0;
  const refused = (s) => nothing(s) && s.effects()[0].state === "dead" && s.rows("SELECT * FROM ei_quarantine_provenance").length === 0;
  check("control: a receipt with the collector's own signature is processed", (await lone(body, { signed: env })).evidence().length === 1);
  const other = edit(body, (t) => t.replace("boom", "fine"));
  check("bytes the collector did not sign, with a real signature for others: refused", refused(await lone(other, { signed: env })));
  check("a signature by an unknown key: refused", refused(await lone(body, { signed: envelopeOf(await signed(body, { key: stranger })) })));
  check("a known key id with another key's signature: refused", refused(await lone(body, { signed: { ...envelopeOf(await signed(body, { key: stranger })), headers: { ...envelopeOf(await signed(body, { key: stranger })).headers, "x-intel-key-id": "collector-1" } } })));
  const rev = await signRequest({ privateKey: reviewer.privateKey, key_id: "reviewer-1", identity: "reviewer", audience: "intel-ingest", method: "POST", path: "/ingest", content_type: "application/x-ndjson", body });
  const byReviewer = await lone(body, { signed: { query: "", content_type: "application/x-ndjson", headers: rev } });
  check("a reviewer's valid signature on a receipt: refused, for being a reviewer's", refused(byReviewer) && /not a collector/.test(byReviewer.effects()[0].last_error), byReviewer.effects()[0].last_error);
  byReviewer.ageObjects("inbox/", STRANDED_AFTER_S + 1); await byReviewer.upkeep();
  check("a refused batch is not queued again by upkeep", byReviewer.q.sent.length === 0 && byReviewer.bucket.keys("inbox/").length === 1);
  check("a signature with its headers missing or of the wrong shape: refused", refused(await lone(body, { signed: {} })) && refused(await lone(body, { signed: { ...env, headers: null } })) && refused(await lone(body, { signed: "yes" })));
  const none = await lone(body, { signed: null });
  check("no signature at all: held for a reviewer, never evidence", nothing(none) && none.effects()[0].result.state === "held" && none.effects()[0].result.reason === "altered" && none.rows("SELECT * FROM ei_quarantine_provenance")[0].declared_digest === null, none.effects()[0]);
  const lied = await lone(body, { signed: env, row: { repository: "attacker/repo", collector: "collector-9", workflow: "x.yml", declared_digest: "sha256:" + "0".repeat(64) } });
  const p = lied.rows("SELECT * FROM ei_quarantine_provenance")[0];
  check("a receipt that lies about its origin: the signed bytes decide", p.repository === REPO && p.collector === "collector-1" && p.declared_digest === sha256(body) && lied.evidence().length === 1, p);
  // A signature captured earlier and used an hour after it was made.
  const late = system(); await late.forge(body, { signed: env });
  for (const o of late.bucket.map.values()) o.uploaded = new Date(Date.now() + 3600_000);
  await late.deliver();
  check("an old signature on a new receipt: refused by R2's own clock", refused(late));
  // One part without its signature: no evidence. It cannot claim the part, so it cannot spoil the artifact either.
  const parts = batchesFor({ run_id: 7951, tests: 1500 });
  const mixed = system();
  for (const [i, x] of parts.entries()) await mixed.forge(x, { signed: i === 1 ? null : envelopeOf(await signed(x)) });
  await mixed.deliver();
  check("an artifact with one unsigned part never becomes evidence", nothing(mixed) && mixed.effects().every((e, i) => e.result?.state === (i === 1 ? "held" : "waiting")), mixed.effects().map((e) => e.result));
  for (const first of [true, false]) {
    const spoil = system(), fake = edit(parts[0], (t) => t.replace("boom", "fake"));
    if (first) await spoil.forge(fake, { signed: null, row: { collector: "totally-fake" } });
    for (const x of parts) await spoil.post(x);
    if (!first) await spoil.forge(fake, { signed: null });
    await spoil.deliver();
    check(`an invented unsigned part (${first ? "first" : "last"}) does not stop the genuine artifact`, spoil.evidence().length === 1 && spoil.rows("SELECT * FROM ei_quarantine_parts").length === parts.length, spoil.effects().map((e) => [e.state, e.result, e.last_error]));
    check("and its claimed sender is not recorded as a fact", spoil.rows("SELECT collector FROM ei_quarantine_provenance WHERE declared_digest IS NULL").map((r) => r.collector).join() === "unverified");
  }
  // Sizes are checked before anything is read into memory.
  const large = system(); await large.forge(body, { signed: env });
  const realGet = large.bucket.get.bind(large.bucket); let reads = 0;
  large.bucket.get = async (k) => { const o = await realGet(k); return o && k.startsWith("quarantine/") ? { ...o, size: 5e9, arrayBuffer: async () => { reads++; throw new Error("read"); } } : o; };
  await large.deliver();
  check("an object too large to be a batch: refused unread", refused(large) && reads === 0, large.effects()[0]);
  // Junk among the ingest Worker's records does not stop the walk, or lost work from being found.
  const w = system(); await w.post(body); w.q.sent.length = 0;
  for (let i = 0; i < 25; i++) await w.bucket.put(`inbox/${String(i).padStart(64, "0")}`, i % 2 ? "{nope" : JSON.stringify({ row: { provenance_id: 7 } }));
  await w.bucket.put("inbox/not-a-digest", "x"); await w.bucket.put("quarantine/sha256/zz", "x");
  await w.bucket.put("incident/a", JSON.stringify({ kind: "tampered", digest: [0, 0, 0, 0, 0, 0, 0, "c".repeat(64)], detail: "x", recorded_at: "2026-12-23T00:00:00Z" }));
  await w.bucket.put("incident/b", JSON.stringify({ kind: "tampered", digest: "sha256:" + "c".repeat(64), detail: "x", recorded_at: "1960-12-23T00:00:00Z" }));
  await w.bucket.put("incident/c", JSON.stringify({ kind: "tampered", digest: "sha256:" + "d".repeat(64), detail: "genuine", recorded_at: "2026-12-23T00:00:00Z" }));
  w.bucket.map.get("quarantine/sha256/zz").uploaded = new Date(Date.now() - 20 * 86400_000);
  w.ageObjects("inbox/", STRANDED_AFTER_S + 1); await w.upkeep(); w.ageObjects("inbox/", -STRANDED_AFTER_S - 1);
  check("junk receipts do not keep a lost batch from being sent again, and are removed", w.q.sent.length === 1 && w.bucket.keys("inbox/").length === 2, [w.q.sent.length, w.bucket.keys("inbox/")]);
  check("junk incidents are dropped, a genuine one is kept", w.bucket.keys("incident/").length === 0 && w.rows("SELECT digest FROM ei_quarantine_incidents").length === 1);
  check("an old object under a name that is no digest is removed", !w.bucket.map.has("quarantine/sha256/zz"));
  await w.deliver();
  check("the lost batch is then processed", w.evidence().length === 1, w.effects());
  // One step that always fails: the others still run and the walk moves on.
  const stuck = system(); await stuck.post(body); stuck.q.sent.length = 0; stuck.ageObjects("nonce/", 3 * 86400);
  const p1 = stuck.d1.prepare.bind(stuck.d1);
  stuck.d1.prepare = (sql) => { if (/ei_retention_holds/.test(sql)) throw new Error("d1 unavailable"); return p1(sql); };
  await stuck.strand(); delete stuck.d1.prepare;
  check("a step that fails does not stop the others", stuck.q.sent.length === 1 && stuck.bucket.keys("nonce/").length === 0);
  const junk = system(); await junk.forge(body, { signed: env });
  await junk.bucket.put(receiptKey("sha256:" + sha256(body)), "{nope"); await junk.deliver();
  check("an unreadable receipt: refused", refused(junk));
  const lost = system(); await lost.forge(body, { signed: env }); await lost.bucket.delete(receiptKey("sha256:" + sha256(body))); await lost.deliver();
  check("no receipt yet: retried, not refused", lost.effects()[0].state === "retry");
}

console.log("a reviewer's replay and reconcile");
{
  const [body] = batchesFor({ run_id: 7960 });
  const token = "reviewer-synthetic-token-" + "x".repeat(20), old = "retired-synthetic-token-" + "y".repeat(20);
  const iso = (d) => new Date(Date.now() + d * 86400_000).toISOString().replace(/\.\d+Z$/, "Z");
  const entry = (t, o = {}) => ({ reviewer: "reviewer-a", sha256: sha256(t), status: "active", not_before: iso(-1), not_after: iso(30), ...o });
  const list = (o) => ({ INTEL_REVIEWER_TOKEN_HASHES: JSON.stringify(o) });
  const dead = async (over = list({ "rk-1": entry(token), "rk-0": entry(old, { status: "revoked" }) })) => {
    const s = system(over); await s.post(body); s.env.INTEL_EVIDENCE.failPuts = 3;
    const msg = s.q.sent.splice(0)[0];
    for (let i = 1; i <= 3; i++) await s.deliver([msg], i);
    return { s, message_id: msg.message_id };
  };
  const { s, message_id } = await dead();
  const ask = { message_id, reason: "storage fault is fixed" };
  check("setup: the work is a dead letter", s.effects()[0].state === "dead");
  check("no token, a wrong one and a revoked one: 401, and nothing is recorded", (await s.review("/review/replay", ask)).status === 401 && (await s.review("/review/replay", ask, token + "z")).status === 401 && (await s.review("/review/replay", ask, old)).status === 401
    && s.rows("SELECT * FROM ei_queue_audit").length === 0 && s.q.sent.length === 0);
  for (const [name, over] of [["expired", { not_before: iso(-10), not_after: iso(-1) }], ["not yet valid", { not_before: iso(1) }]]) check(`a token ${name}: 401`, (await system(list({ k: entry(token, over) })).review("/review/replay", ask, token)).status === 401);
  for (const [name, v] of [["missing", undefined], ["not JSON", "{"], ["empty", "{}"], ["one malformed entry", JSON.stringify({ a: entry(token), b: { ...entry(old), sha256: "short" } })], ["a token valid for years", JSON.stringify({ a: entry(token, { not_after: iso(900) }) })], ["one token under two reviewers", JSON.stringify({ a: entry(token), b: entry(token, { reviewer: "reviewer-b" }) })]])
    check(`verifier list ${name}: every review is refused (503)`, (await system({ INTEL_REVIEWER_TOKEN_HASHES: v }).review("/review/replay", ask, token)).status === 503);
  check("other methods, paths and fields are refused", (await quiet(() => worker.fetch(new Request("https://engine.invalid/review/replay", { headers: { authorization: `Bearer ${token}` } }), s.env))).status === 405
    && (await s.review("/review/admit", {}, token)).status === 404 && (await s.review("/healthz", {}, token)).status === 404 && (await s.review("/review/replay", { ...ask, identity: { role: "reviewer", id: "someone" } }, token)).status === 400);
  check("a reason is required", (await s.review("/review/replay", { message_id, reason: " " }, token)).body.error?.code === "reason_required" && s.q.sent.length === 0);
  s.env.INTEL_INGEST_STATE = "stopped";
  check("stopped: no replay", (await s.review("/review/replay", ask, token)).status === 503 && s.q.sent.length === 0);
  s.env.INTEL_INGEST_STATE = "enabled";
  const ok = await s.review("/review/replay", ask, token);
  const audit = s.rows("SELECT * FROM ei_queue_audit WHERE action = 'queue.replay'");
  check("a reviewer replays it: queued once, audited under the person's id with the reason", ok.status === 200 && s.q.sent.length === 1 && audit.length === 1 && audit[0].actor_id === "reviewer-a" && audit[0].reason === ask.reason, [ok, audit]);
  check("a second replay is refused", (await s.review("/review/replay", ask, token)).status === 409 && s.q.sent.length === 1);
  await s.deliver();
  check("the replayed work completes", s.effects()[0].state === "done" && s.evidence().length === 1, s.effects()[0]);
  check("a queue message cannot ask for a replay", (await s.deliver([{ kind: "queue.replay", message_id }]))[0].acked === 1 && s.q.sent.length === 0);
  const over = await dead();
  over.s.d1.db.prepare("INSERT INTO ei_quota_counters (key, requests, bytes, expires_at) VALUES (?, 1000000, 0, 9999999999)").run(`q:reviewer:3600:${Math.floor(Date.now() / 3600_000)}`);
  const limited = await over.s.review("/review/replay", { ...ask, message_id: over.message_id }, token);
  check("a reviewer over quota: 429, nothing replayed", limited.status === 429 && over.s.q.sent.length === 0, limited);
  const refusedSig = system(list({ "rk-1": entry(token) }));
  await refusedSig.forge(body, { signed: envelopeOf(await signed(body, { key: stranger })) });
  const mid = refusedSig.q.sent[0].message_id; await refusedSig.deliver();
  await refusedSig.review("/review/replay", { message_id: mid, reason: "try again" }, token); await refusedSig.deliver();
  check("a replay does not get past the signature check", refusedSig.evidence().length === 0 && refusedSig.effects()[0].state === "dead");

  const c = system(list({ "rk-1": entry(token) }));
  c.bucket.pageSize = 2;
  for (let i = 0; i < 5; i++) await c.post(batchesFor({ run_id: 7970 + i })[0]);
  await c.deliver(); await c.post(batchesFor({ run_id: 7980 })[0]);
  const clean = await c.review("/review/reconcile", {}, token);
  check("reconcile: a used system with one batch still waiting has no finding", clean.status === 200 && c.rows("SELECT * FROM ei_queue_findings").length === 0, clean);
  await c.bucket.put(`quarantine/sha256/${"d".repeat(64)}`, "x");
  await c.bucket.delete(c.bucket.keys()[0]);
  const found = await c.review("/review/reconcile", {}, token);
  // A batch stored between the two listings has a row and no listed key.
  const race = system(list({ "rk-1": entry(token) })); await race.post(body); await race.deliver();
  const realList = race.bucket.list.bind(race.bucket);
  race.bucket.list = async (o) => ({ ...(await realList(o)), objects: [] });
  check("reconcile: an object the listing missed is looked up before it is called missing", (await race.review("/review/reconcile", {}, token)).status === 200 && race.rows("SELECT * FROM ei_queue_findings").length === 0);
  const flood = system(list({ "rk-1": entry(token) }));
  for (let i = 0; i < 1500; i++) flood.bucket.map.set(`quarantine/sha256/junk-${i}`, { bytes: new Uint8Array(), uploaded: new Date() });
  let statements = 0; const fp = flood.d1.prepare.bind(flood.d1); flood.d1.prepare = (q) => { statements++; return fp(q); };
  const flooded = await flood.review("/review/reconcile", {}, token);
  check("reconcile: 1500 junk objects are recorded in a few statements", flooded.body.foreign_keys?.recorded === 1500 && statements < 40, [statements, flooded]);
  check("reconcile: an unexplained object and a missing one are both reported", found.status === 200 && c.rows("SELECT DISTINCT digest FROM ei_queue_findings").length === 2, [found, c.rows("SELECT * FROM ei_queue_findings")]);
}

console.log("retention");
{
  const DAY = 86400, [body] = batchesFor({ run_id: 7990 }), key = `quarantine/sha256/${sha256(body)}`;
  const s = system(); await s.post(body); await s.deliver();
  s.ageObjects("quarantine/", 13 * DAY); await s.upkeep();
  check("13 days: the batch is kept", s.bucket.map.has(key));
  s.ageObjects("quarantine/", 2 * DAY);
  s.d1.db.prepare("INSERT INTO ei_retention_holds (digest, reason, placed_by, placed_at) VALUES (?, 'synthetic', 'reviewer-a', 1)").run(sha256(body));
  await s.upkeep();
  check("a legal hold keeps it past its time", s.bucket.map.has(key));
  s.d1.db.prepare("UPDATE ei_retention_holds SET released_by = 'reviewer-a', released_at = 2").run();
  const real = s.d1.prepare.bind(s.d1);
  s.d1.prepare = (sql) => { if (/ei_quarantine_removals \(/.test(sql)) throw new Error("d1 unavailable"); return real(sql); };
  await s.upkeep();
  check("nothing is removed when the removal cannot be recorded first", s.bucket.map.has(key));
  delete s.d1.prepare;
  await s.upkeep();
  check("otherwise it is removed and the reason recorded; rows and evidence object stay", !s.bucket.map.has(key) && s.rows("SELECT * FROM ei_quarantine_removals").length === 1 && s.rows("SELECT * FROM ei_quarantine_objects").length === 1 && s.env.INTEL_EVIDENCE.map.size === 1);
  const around = (d) => new Date(Date.now() + d * 864e5).toISOString().slice(0, 19) + "Z";
  s.env.INTEL_REVIEWER_TOKEN_HASHES = JSON.stringify({ k: { reviewer: "reviewer-a", sha256: sha256("t".repeat(40)), status: "active", not_before: around(-1), not_after: around(1) } });
  const reconciled = () => s.review("/review/reconcile", {}, "t".repeat(40));
  const rec = await reconciled();
  check("reconcile finds nothing wrong with removed batches", rec.status === 200 && s.rows("SELECT * FROM ei_queue_findings").length === 0, rec);
  await s.post(body); await s.deliver();
  check("the same batch sent again after its removal makes no second evidence", s.evidence().length === 1);
  check("reconcile: nor once it was sent again", (await reconciled()).status === 200 && s.rows("SELECT * FROM ei_queue_findings").length === 0);

  // Stored 15 days ago and sent again today, or never processed at all (a long stop): not removed under the work.
  const late = system(); await late.post(body); await late.deliver(); late.ageObjects("quarantine/", 15 * DAY);
  late.d1.db.prepare("INSERT INTO ei_queue_effects (effect_key, kind, digest, provenance_id, state, attempts, message_id, first_seen_at, updated_at) SELECT kind || ':x', kind, digest, provenance_id, 'retry', 1, message_id, 1, 1 FROM ei_queue_effects").run();
  await late.upkeep();
  check("a batch with open work is kept past its time", late.bucket.map.has(key));
  const stopped = system(); await stopped.post(body); stopped.q.sent.length = 0;
  stopped.ageObjects("quarantine/", 15 * DAY); stopped.ageObjects("inbox/", 15 * DAY); await stopped.upkeep();
  check("a batch never processed is queued after 15 days, not removed", stopped.bucket.map.has(key) && stopped.q.sent.length === 1);
  await stopped.deliver();
  check("and it ends in the ledger, where a reviewer can see it", stopped.effects().length === 1, stopped.effects());

  const parts = batchesFor({ run_id: 7991, tests: 1500 }), a = system();
  for (const x of parts) await a.post(x);
  await a.deliver(); a.d1.db.prepare("UPDATE ei_evidence SET state = 'admitted', decided_at = staged_at").run();
  a.ageObjects("quarantine/", 15 * DAY); await a.upkeep();
  check("every part of an admitted artifact is kept, not only the last one", a.bucket.keys().length === parts.length, a.bucket.keys().length);

  const t = system(); await t.post(body); await t.deliver([{ kind: "smoke", id: "old" }]);
  await t.bucket.put("incident/1", JSON.stringify({ kind: "digest_mismatch", digest: "sha256:" + "c".repeat(64), key: "x", detail: "synthetic", recorded_at: "2026-12-23T00:00:00Z" }));
  await t.bucket.put("incident/2", "{nope"); await t.bucket.put("unknown/1", "x");
  for (const p of ["nonce/", "quota/", "smoke/"]) t.ageObjects(p, 15 * DAY);
  const fresh = system(); await fresh.post(body); await fresh.deliver();
  check("a request id and quota entries in use are kept", fresh.bucket.keys("nonce/").length === 1 && fresh.bucket.keys("quota/").length === 2);
  t.bucket.pageSize = 2; t.q.sent.length = 0;
  for (let i = 0; i < 4; i++) await t.upkeep();
  check("used request ids, quota entries and smoke markers are removed, across pages", ["nonce/", "quota/", "smoke/"].every((p) => t.bucket.keys(p).length === 0), [...t.bucket.map.keys()]);
  check("incidents move to the database; a key nobody knows is left alone", t.bucket.keys("incident/").length === 0 && t.rows("SELECT * FROM ei_quarantine_incidents").length === 1 && t.bucket.map.has("unknown/1"));
}

console.log("backup and restore of the pipeline's state");
{
  const s = happy;
  const target = { db: new DatabaseSync(":memory:"), r2: { quarantine: new Bucket("q2"), evidence: new Bucket("e2") } };
  const b = await createBackup({ db: s.d1.db, r2: { quarantine: quarantineObjects(s.env.INTEL_QUARANTINE), evidence: s.env.INTEL_EVIDENCE }, tables: TABLES, createdAt: "2026-12-23T00:00:00Z", source: { environment: "intel-local", d1: "intel_local", r2: "intel-local" }, orphans: "error" });
  check("backup of a used system: no error or warning", b.findings.every((f) => f.severity === "info"), b.findings);
  const rep = await restoreBackup(b, { ...target, target: { environment: "intel-local", d1: { name: "intel_local_restore" }, r2: { name: "intel-local-restore" } }, expectedManifestSha256: b.manifest.manifest_sha256 });
  check("restore: every row, object and reference verifies", rep.ok && rep.summary.restored === true, rep.findings);
  check("restore: every quarantined batch can be read again", (await quarantineReadable(target)).ok);
  const r = system({ INTEL_QUARANTINE: target.r2.quarantine, INTEL_EVIDENCE: target.r2.evidence });
  r.d1.db = target.db;
  const [body] = batchesFor();
  const again = await r.post(body);
  await r.deliver();
  check("restored system: a batch processed before the backup is known and not processed again", again.status === 200 && r.evidence().length === 1 && r.effects()[0].attempts === 1, again);
  await r.post(batchesFor({ run_id: 7800 })[0]); await r.deliver();
  check("restored system: new work is accepted and staged", r.evidence().length === 2, r.effects().at(-1));
}

// ---------------------------------------------------------------- part 3
console.log("both bundled Workers in local workerd");
{
  const cfg = readConfig(), icfg = readConfig(INGEST_CONFIG_PATH), bundle = await bundleIntelWorker(), ibundle = await bundleIntelWorker("tools/intel/worker/ingest.js");
  check("both bundles hold only tools/intel files", bundle.inputs.length > 5 && ibundle.inputs.length > 5 && [...bundle.inputs, ...ibundle.inputs].every((f) => f.startsWith("tools/intel/")), bundle.inputs);
  check("the ingest bundle holds no database code", !ibundle.inputs.some((f) => /d1-stores|pipeline\.mjs|cas\.mjs|review\.mjs/.test(f)), ibundle.inputs);
  const { Miniflare, convertV4MiniflareOptions } = await import(path.join(root, "node_modules/miniflare/dist/src/index.js"));
  const opts = miniflareOptions(cfg, { scriptPath: bundle.scriptPath });
  Object.assign(opts.bindings, { INTEL_INGEST_ENABLED: "1", INTEL_INGEST_STATE: "enabled", INTEL_COLLECTOR_VERIFY_KEYS: KEYRING });
  const iopts = miniflareOptions(icfg, { scriptPath: ibundle.scriptPath });
  Object.assign(iopts.bindings, { INTEL_INGEST_ENABLED: "1", INTEL_INGEST_STATE: "enabled", INTEL_COLLECTOR_VERIFY_KEYS: KEYRING });
  // The ingest Worker is the one requests reach; both share the bucket and the queue by name.
  const mf = new Miniflare(convertV4MiniflareOptions({ cf: false, workers: [iopts, opts] }));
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
    {
      // The atomic save of decisions, on D1 itself: node:sqlite is not proof of its transactions.
      const zero = { seq: 0, hash: "0".repeat(64) }, ids = async (stream) => (await loadLog(db, stream)).log.length;
      const first = await saveLogs(db, { rights: { head: zero, log: [{ a: 1 }] }, crosswalk: { head: zero, log: [] } });
      check("workerd: a decision is saved when no log it read has moved", first?.rights.seq === 1);
      check("workerd: a decision that read a log which has moved since is not saved", await saveLogs(db, { crosswalk: { head: zero, log: [{ b: 1 }] }, rights: { head: zero, log: [] } }) === null && await ids("crosswalk") === 0);
      const race = await Promise.all(Array.from({ length: 8 }, (_, i) => saveLogs(db, { admission: { head: zero, log: [{ i }] }, "reviewer-authz": { head: zero, log: [{ i }] } })));
      check("workerd: of eight decisions at once exactly one is saved, in both of its logs", race.filter(Boolean).length === 1 && await ids("admission") === 1 && await ids("reviewer-authz") === 1, race);
      const engine = await mf.getWorker(cfg.name);
      check("workerd: the bundled engine answers its review paths only with a verifier list", (await engine.fetch("https://engine.invalid/review/open", { method: "POST", body: "{}" })).status === 503);
    }
    const q = await mf.getQueueProducer("INTEL_PROCESSING", cfg.name);
    await q.send({ kind: "unknown", id: "u1" });
    check("workerd: a poison message is recorded as a dead letter in D1", await waitFor(() => db.prepare("SELECT dlq_id FROM ei_queue_dead_letters WHERE poison = 1").first()));
  } finally { await mf.dispose(); bundle.dispose(); ibundle.dispose(); }
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
