// INT-013 (#1081): authenticated ingestion endpoint (tools/intel/lib/ingest.js).
//
// Part 1 runs the real handler in a local workerd (Miniflare) with an
// in-memory R2 bucket: the environment gate, the authorization matrix over
// INT-018 signed requests, body limits, validation, classification, and the
// INT-016 create-only quarantine write with provenance. Part 2 drives the
// handler directly for what an HTTP client cannot send (a body longer than its
// Content-Length) and for injected failures (nonce store, quota). Part 3
// checks isolation.
//
// Keys are generated here; canaries are assembled at run time. Nothing is
// deployed, no Cloudflare account is used, and the run is offline.
//
//   node --import ./test/lib/net-guard.mjs test/intel-ingest.mjs
import fs from "node:fs";
import os from "node:os";
import http from "node:http";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { generateSigningKeyPair, signRequest, loadKeyring, memoryNonceStore } from "../tools/intel/lib/signature.js";
import { createQuarantine, memoryObjects, memoryManifest, defaultQuarantinePolicy } from "../tools/intel/lib/quarantine.js";
import { createIngestHandler, checkEnvironment, ALLOWED_ENV, ERROR_CODES, CONTRACT_VERSION } from "../tools/intel/lib/ingest.js";
import { createRegistry } from "../tools/intel/lib/validate.js";
import { classifyRecord } from "../tools/intel/lib/redaction.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 500)));
}

// ---------------------------------------------------------------- keys and fixtures
const NOW = Math.floor(Date.now() / 1000);
const collector = await generateSigningKeyPair(), collector2 = await generateSigningKeyPair(), reviewer = await generateSigningKeyPair(), revoked = await generateSigningKeyPair(), stranger = await generateSigningKeyPair();
const window = { not_before: NOW - 86400, not_after: NOW + 86400 };
const keyringJson = JSON.stringify({
  "collector-1": { identity: "collector", public_key: collector.public_key, status: "active", ...window },
  "collector-2": { identity: "collector", public_key: collector2.public_key, status: "active", ...window },
  "reviewer-1": { identity: "reviewer", public_key: reviewer.public_key, status: "active", ...window },
  "collector-old": { identity: "collector", public_key: revoked.public_key, status: "revoked", ...window },
});
const AUD = "intel-ingest";
const NDJSON = "application/x-ndjson";

const AN = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const rnd = (n) => Array.from(crypto.randomBytes(n), (b) => AN[b % AN.length]).join("");
const ghCanary = ["gh", "p_", rnd(36)].join("");
const apiCanary = "Pw" + rnd(20);
const canaries = [ghCanary, apiCanary];
const leaked = (s) => canaries.filter((c) => s.includes(c));

const header = (n, o = {}) => JSON.stringify({ record_type: "batch", schema_version: 1, batch_id: "b-" + crypto.randomUUID().slice(0, 8), producer: "synthetic-collector",
  created_at: "2026-12-19T10:00:00Z", record_count: n, source_repository: "example-org/example-repo", source_commit: "0123456789abcdef0123456789abcdef01234567",
  source_run_id: 4242, source_run_attempt: 1, source_workflow: "CI", source_artifact: "test-results", ...o });
const rec = (id, o = {}) => JSON.stringify({ record_type: "synthetic_case", schema_version: 1, record_id: id, name: "case " + id, outcome: "passed", duration_ms: 5, ...o });
const batch = (recs, h = {}) => [header(recs.length, h), ...recs].join("\n") + "\n";

/** Sign as `key` (default the collector); returns the url and fetch init to send. */
async function signed(body, { key = collector, key_id = "collector-1", identity = "collector", audience = AUD, path: p = "/ingest", query = "", content_type = NDJSON, timestamp, nonce, sendPath, sendQuery } = {}) {
  const h = await signRequest({ privateKey: key.privateKey, key_id, identity, audience, method: "POST", path: p, query, body: new TextEncoder().encode(body), content_type, timestamp, nonce });
  const q = sendQuery ?? query;
  return { url: "http://ingest.invalid" + (sendPath ?? p) + (q ? "?" + q.replace(/^\?/, "") : ""), init: { method: "POST", body, headers: h } };
}

// ---------------------------------------------------------------- part 1: workerd
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "intel-ingest-"));
const out = path.join(dir, "entry.js");
await build({ entryPoints: [path.join(root, "test/fixtures/intel/ingest/entry.js")], bundle: true, format: "esm", outfile: out, platform: "neutral", logLevel: "silent" });
const outbound = [];
const baseEnv = { INTEL_ENVIRONMENT: "intel-local", INTEL_INGEST_ENABLED: "1", INTEL_INGEST_STATE: "enabled", INTEL_COLLECTOR_VERIFY_KEYS: keyringJson };
const mfFor = (bindings = {}, extra = {}) => new Miniflare(convertV4MiniflareOptions({
  modules: true, modulesRoot: dir, scriptPath: out, compatibilityDate: "2026-01-01",
  cf: false, // no cf.json download: the run stays offline
  r2Buckets: ["INTEL_QUARANTINE"], queueProducers: { INTEL_PROCESSING: "test-work" }, bindings: { ...baseEnv, ...bindings },
  // The Worker has no business on the network: any outbound fetch is recorded and refused.
  outboundService: (req) => { outbound.push(req.url); return new Response("blocked", { status: 503 }); },
  ...extra,
}));
const send = async (mf, s) => { const r = await mf.dispatchFetch(s.url, s.init); return { status: r.status, headers: r.headers, body: await r.json() }; };
// The endpoint refuses a large body without reading it, and workerd then closes
// the connection. dispatchFetch pools connections, so the next request could be
// sent on the closing one ("other side closed"). A large body gets its own.
const sendLarge = async (mf, s) => {
  const base = await mf.ready;
  return new Promise((resolve, reject) => {
    const req = http.request(new URL(new URL(s.url).pathname, base), { method: "POST", agent: false, headers: { ...s.init.headers, "content-length": Buffer.byteLength(s.init.body) } }, (res) => {
      const parts = [];
      res.on("data", (d) => parts.push(d)).on("error", reject);
      res.on("end", () => { try { resolve({ status: res.statusCode, headers: new Headers(res.headers), body: JSON.parse(Buffer.concat(parts).toString("utf8")) }); } catch (e) { reject(e); } });
    });
    req.on("error", reject);
    req.end(s.init.body);
  });
};
const ctl = async (mf, p) => (await mf.dispatchFetch("http://test-control.invalid" + p)).json();

let mf = mfFor();
try {
  const probe = await ctl(mf, "/create-only");
  check("workerd R2 honours onlyIf etagDoesNotMatch \"*\" (create-only; INT-016's open question)", probe.first && probe.second_refused && probe.kept === "one", probe);

  let r = await send(mf, { url: "http://ingest.invalid/other", init: {} });
  check("route: other path → 404", r.status === 404 && r.body.error.code === "not_found");
  r = await send(mf, { url: "http://ingest.invalid/ingest", init: {} });
  check("route: GET /ingest → 405 with Allow", r.status === 405 && r.headers.get("allow") === "POST");

  const good = batch([rec("r-1")]);
  r = await send(mf, { url: "http://ingest.invalid/ingest", init: { method: "POST", body: good, headers: { "content-type": NDJSON } } });
  check("auth: anonymous → 401, generic body, WWW-Authenticate", r.status === 401 && JSON.stringify(r.body.error) === '{"code":"unauthorized"}' && /IntelSignature/.test(r.headers.get("www-authenticate")), r);

  r = await sendLarge(mf, { url: "http://ingest.invalid/ingest", init: { method: "POST", body: "x".repeat(70000), headers: { "content-type": NDJSON } } });
  check("auth: anonymous with an oversized body → 401 before the body is considered", r.status === 401, r);

  const replayed = await signed(good);
  const matrix = [
    ["signature headers partly missing", async () => { const s = await signed(good); delete s.init.headers["x-intel-nonce"]; return s; }],
    ["signed by an unknown key", () => signed(good, { key: stranger })],
    ["unknown key id", () => signed(good, { key_id: "ghost-1" })],
    ["revoked key", () => signed(good, { key: revoked, key_id: "collector-old" })],
    ["identity header not the key's", () => signed(good, { identity: "reviewer" })],
    ["wrong audience", () => signed(good, { audience: "intel-release" })],
    ["timestamp too old", () => signed(good, { timestamp: NOW - 3600 })],
    ["timestamp in the future", () => signed(good, { timestamp: NOW + 3600 })],
    ["body changed after signing", async () => { const s = await signed(good); s.init.body = batch([rec("r-2")]); return s; }],
    ["path changed after signing", () => signed(good, { path: "/ingest/other", sendPath: "/ingest" })],
    ["query added after signing", () => signed(good, { sendQuery: "batch=1" })],
    ["content type changed after signing", async () => { const s = await signed(good, { content_type: "application/jsonl" }); s.init.headers["content-type"] = NDJSON; return s; }],
  ];
  for (const [name, make] of matrix) {
    r = await send(mf, await make());
    check(`auth: ${name} → 401 unauthorized`, r.status === 401 && r.body.error.code === "unauthorized" && Object.keys(r.body.error).length === 1, r);
  }
  r = await send(mf, replayed);
  check("auth: first use of a signed request → 202", r.status === 202, r);
  r = await send(mf, replayed);
  check("auth: the same signed request again (replay) → 401", r.status === 401, r);
  r = await send(mf, await signed(good, { key: reviewer, key_id: "reviewer-1", identity: "reviewer" }));
  check("auth: a valid reviewer signature lacks ingest.submit → 403", r.status === 403 && r.body.error.code === "forbidden", r);
  check("auth: rejected requests stored nothing (one object, from the accepted request)", (await ctl(mf, "/list")).length === 1);

  let s = await signed(good, { content_type: "application/json" });
  r = await send(mf, s);
  check("limits: content type other than NDJSON → 415", r.status === 415, r);
  s = await signed("x".repeat(70000));
  r = await sendLarge(mf, s);
  check("limits: declared length over the limit → 413", r.status === 413, r);
  s = await signed(good);
  s.init.body = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(good)); c.close(); } });
  s.init.duplex = "half";
  r = await send(mf, s);
  check("limits: no Content-Length (chunked) → 411", r.status === 411, r);

  r = await send(mf, await signed(header(1) + "\n" + `{"record_type":"synthetic_case","name":"${ghCanary}",` + "\n"));
  check("validation: broken JSON → 422 with reason, line and no payload", r.status === 422 && r.body.error.reason === "json_syntax" && r.body.error.line === 2 && leaked(JSON.stringify(r.body)).length === 0, r);
  r = await send(mf, await signed(batch([rec("r-1", { surprise: ghCanary })])));
  check("validation: unknown field → 422, key not echoed", r.status === 422 && r.body.error.reason === "unknown_field" && r.body.error.path === "<key>", r);
  r = await send(mf, await signed(batch([rec("r-1")], { source_artifact: undefined })));
  check("provenance: header without source_artifact → 422 missing_provenance", r.status === 422 && r.body.error.code === "missing_provenance" && r.body.error.path === "source_artifact", r);
  r = await send(mf, await signed(batch([rec("r-1"), rec("r-2", { log: "owner maintainer@corp-mail.io" })])));
  check("redaction: customer data refuses the whole batch → 422, nothing stored", r.status === 422 && r.body.error.code === "customer_data" && r.body.error.line === 3 && r.body.error.path === "log" && (await ctl(mf, "/list")).length === 1 && !JSON.stringify(r.body).includes("corp-mail"), r);

  const body = batch([rec("clean-1"), rec("secret-1", { log: `push failed with ${ghCanary}` }), rec("field-1", { api_key: apiCanary }), rec("chain-1", { log: "deployer 0x" + "Ab".repeat(20) })]);
  r = await send(mf, await signed(body));
  check("accept: valid batch → 202 with counts (restricted records counted as quarantined)", r.status === 202 && r.body.records === 4 && r.body.accepted === 1 && r.body.quarantined === 2 && r.body.accepted_redacted === 1 && r.body.duplicate === false, r);
  const stored = Buffer.from(await (await mf.dispatchFetch("http://test-control.invalid/object?key=" + encodeURIComponent(r.body.object_key))).arrayBuffer()).toString("utf8");
  const sha = crypto.createHash("sha256").update(stored).digest("hex");
  check("accept: stored under INT-016's content address of the stored bytes", r.body.object_key === `quarantine/sha256/${sha}` && r.body.digest === `sha256:${sha}`, r.body);
  const was = body.split("\n"), now = stored.split("\n");
  check("redact first: no credential reaches the quarantine store (CI24-05)", leaked(stored).length === 0 && leaked(body).length === 2, now.slice(2, 4));
  check("redact first: only the two records with a credential change; every other line is byte for byte", now.length === was.length && now.every((l, i) => (l === was[i]) === (i !== 2 && i !== 3)), now);
  check("redact first: the redacted records keep their other fields", now[2] === was[2].replace(ghCanary, "[REDACTED:github_token]") && now[3] === was[3].replace(apiCanary, "[REDACTED:secret_field]"), now.slice(2, 4));
  check("redact first: the stored records are still restricted, so never released", now.slice(1, -1).map((l) => classifyRecord(JSON.parse(l)).disposition).join() === "accept,quarantine,quarantine,accept_redacted");
  check("redact first: the response says the stored bytes are not the signed ones", r.body.exact === false, r.body);
  const prov = await ctl(mf, "/provenance?digest=" + encodeURIComponent(r.body.digest));
  check("accept: provenance row binds repository, commit, run, workflow and artifact; the sender of redacted bytes is not recorded as verified", prov.length === 1 && prov[0].collector === "unverified" && prov[0].repository === "example-org/example-repo" && prov[0].run_id === "4242" && prov[0].workflow === "CI" && prov[0].artifact === "test-results", prov);
  check("redact first: the signed digest is not kept when the bytes changed", prov[0].declared_digest === null, prov);
  check("accept: response carries no canary", leaked(JSON.stringify(r.body)).length === 0);

  const body2 = batch([rec("second-collector")]);
  r = await send(mf, await signed(body2, { key: collector2, key_id: "collector-2" }));
  const prov2 = await ctl(mf, "/provenance?digest=" + encodeURIComponent(r.body.digest));
  const sha2 = crypto.createHash("sha256").update(body2).digest("hex");
  check("accept: a batch without a credential is stored as the exact signed bytes, with the signed digest", r.body.exact === true && r.body.digest === `sha256:${sha2}` && prov2[0].declared_digest === `sha256:${sha2}`, prov2);
  check("accept: provenance names the key that signed (a second collector key)", r.status === 202 && prov2.length === 1 && prov2[0].collector === "collector-2", prov2);

  r = await send(mf, await signed(body));
  check("idempotent: same bytes, new signature → 200 duplicate, still one object for them", r.status === 200 && r.body.duplicate === true && (await ctl(mf, "/list")).filter((k) => k.endsWith(sha)).length === 1, r);

  // Nothing with a credential is stored when it cannot be replaced.
  const before = (await ctl(mf, "/list")).length;
  r = await send(mf, await signed(batch([rec("ok-1"), rec(ghCanary)])));
  check("redact first: a credential in a field that cannot hold a marker (record_id) → 422 not_redactable", r.status === 422 && r.body.error.code === "not_redactable" && r.body.error.line === 3 && r.body.error.path === "record_id", r);
  r = await send(mf, await signed(batch([rec("ok-1")], { source_artifact: ghCanary })));
  check("redact first: a credential in the batch header → 422 credential_in_header", r.status === 422 && r.body.error.code === "credential_in_header" && r.body.error.path === "source_artifact", r);
  r = await send(mf, await signed(batch([rec("ok-1")], { batch_id: "8.8.4.4" })));
  check("redaction: customer data (a public address) in the batch header → 422 customer_data", r.status === 422 && r.body.error.code === "customer_data" && r.body.error.line === 1, r);
  check("redact first: none of the three stored anything or echoed the value", (await ctl(mf, "/list")).length === before);
  const marked = batch([rec("m-1", { log: "push with [REDACTED:github_token]" })]);
  r = await send(mf, await signed(marked));
  check("redact first: a record redacted by its sender keeps its bytes and is counted as quarantined", r.status === 202 && r.body.exact === true && r.body.quarantined === 1 && r.body.digest === "sha256:" + crypto.createHash("sha256").update(marked).digest("hex"), r);

  const logs = await ctl(mf, "/logs");
  const all = logs.join("\n");
  check(`logs: one structured line per request (${logs.length})`, logs.length >= 25 && logs.every((l) => { const e = JSON.parse(l); return e.event === "ingest.request" && e.contract === CONTRACT_VERSION && /^[0-9a-f-]{36}$/.test(e.request_id); }), logs.slice(0, 2));
  check("logs: precise reasons are logged, not returned", ["bad_signature", "wrong_audience", "identity_key_mismatch", "key_revoked", "replay", "grant_missing", "body_digest_mismatch", "missing_header"].every((c) => all.includes(`"code":"${c}"`)), all.match(/"code":"[a-z_]+"/g));
  check("logs: accepted batches log their object key, nothing dropped", logs.map((l) => JSON.parse(l)).filter((e) => e.status === 202).every((e) => e.object_key?.startsWith("quarantine/sha256/") && !("dropped_fields" in e)));
  check("logs: no canary, no customer data, no signature or key material", leaked(all).length === 0 && !all.includes("corp-mail") && !all.includes(collector.public_key) && !/x-intel-signature/i.test(all));
  check("network: the Worker made no outbound request", outbound.length === 0, outbound);
} finally {
  await mf.dispose();
}

// The environment gate, in the runtime.
for (const [name, bindings, extra, reason] of [
  ["ingestion not enabled (INT-002 default)", { INTEL_INGEST_ENABLED: "0" }, {}, "ingest_disabled"],
  ["kill switch drain", { INTEL_INGEST_STATE: "drain" }, {}, "ingest_disabled"],
  ["kill switch stopped", { INTEL_INGEST_STATE: "stopped" }, {}, "ingest_disabled"],
  ["kill switch with stray whitespace", { INTEL_INGEST_STATE: "enabled " }, {}, "ingest_disabled"],
  ["wrong environment name", { INTEL_ENVIRONMENT: "production" }, {}, "misconfigured"],
  ["a production D1 attached", {}, { d1Databases: ["HEALTH_DB"] }, "misconfigured"],
  ["a KV namespace attached", {}, { kvNamespaces: ["PROFILE_CACHE"] }, "misconfigured"],
  ["an unknown variable", { DEBUG: "1" }, {}, "misconfigured"],
]) {
  mf = mfFor(bindings, extra);
  try {
    const r = await send(mf, await signed(batch([rec("r-1")])));
    const list = await ctl(mf, "/list");
    check(`environment: ${name} → 503 ${reason}, nothing stored`, r.status === 503 && r.body.error.code === reason && list.length === 0, r);
  } finally { await mf.dispose(); }
}
fs.rmSync(dir, { recursive: true, force: true });

// ---------------------------------------------------------------- part 2: direct
{
  const registry = createRegistry().freeze();
  const objects = memoryObjects(), manifest = memoryManifest();
  const env = { ...baseEnv, INTEL_QUARANTINE: { put() {}, get() {} }, INTEL_PROCESSING: { send() {} } };
  const keyring = loadKeyring(JSON.parse(keyringJson));
  const mk = (o = {}) => createIngestHandler({ registry, keyring, nonces: memoryNonceStore(), limits: { maxBatchBytes: 1024 }, sink: () => {},
    quarantine: () => createQuarantine({ objects, manifest, authorize: defaultQuarantinePolicy }), ...o });
  const req = async (body, o = {}) => {
    const s = await signed(typeof body === "string" ? body : "x", o);
    return { url: s.url, method: "POST", headers: new Headers(s.init.headers), body: typeof body === "string" ? new Blob([body]).stream() : body };
  };
  const big = new TextEncoder().encode("x".repeat(4096));
  const r0 = await req(new ReadableStream({ start(c) { for (let i = 0; i < 8; i++) c.enqueue(big); c.close(); } }));
  r0.headers.set("content-length", "10");
  let res = await mk().fetch(r0, env);
  check("direct: body longer than Content-Length → 413 by the running cap", res.status === 413, res.status);
  {
    // Broken off by the client, before or after the first bytes: a refusal like any other, nothing used up.
    for (const [name, start] of [["at once", 0], ["after some bytes", 1]]) {
      const lines = []; let reserved = 0, puts = 0;
      const h = mk({ sink: (l) => lines.push(l), nonces: { reserve() { reserved++; return true; } }, quarantine: () => ({ put: async () => { puts++; return { ok: false, reason: "store_error" }; } }) });
      const rq = await req(new ReadableStream({ pull(c) { if (start && !this.sent) { this.sent = true; c.enqueue(new Uint8Array(3)); } else c.error(new Error("connection lost, detail")); } }));
      rq.headers.set("content-length", "10");
      const r = await h.fetch(rq, env).catch((e) => ({ status: "threw " + e.message }));
      const j = r.json ? await r.json() : null, l = lines.length === 1 ? JSON.parse(lines[0]) : {};
      check(`direct: body stream fails ${name} → 400 with a request id and one log line; no nonce used, nothing stored`, r.status === 400 && j.error.code === "bad_content_length" && !JSON.stringify(j).includes("detail") && j.request_id === l.request_id
        && r.headers.get("x-request-id") === l.request_id && l.code === "body_unreadable" && reserved === 0 && puts === 0, [r.status, j, lines]);
    }
  }
  for (const [name, cl, status] of [["non-numeric length", "12abc", 400], ["negative length", "-1", 400], ["11-digit length", "99999999999", 400]]) {
    const r1 = await req("x"); r1.headers.set("content-length", cl);
    res = await mk().fetch(r1, env);
    check(`direct: ${name} → ${status}`, res.status === status, res.status);
  }
  const hdrOnly = batch([]);
  const withLen = async () => { const r = await req(hdrOnly); r.headers.set("content-length", String(hdrOnly.length)); return r; };
  res = await mk({ nonces: { reserve() { throw new Error("down"); } } }).fetch(await withLen(), env);
  check("direct: nonce store down → 503 misconfigured (not 401)", res.status === 503 && (await res.json()).error.code === "misconfigured", res.status);
  res = await mk({ admit: async () => ({ ok: false, reason: "quota-requests" }) }).fetch(await withLen(), env);
  check("direct: INT-006 quota refusal → 429", res.status === 429, res.status);
  res = await mk({ admit: async () => { throw new Error("counter store down"); } }).fetch(await withLen(), env);
  check("direct: INT-006 quota store down → 503", res.status === 503, res.status);
  res = await mk({ keyring: () => { throw new Error("bad json"); } }).fetch(await withLen(), env);
  check("direct: unreadable keyring → 503 misconfigured", res.status === 503, res.status);
  res = await mk({ quarantine: () => ({ put: async () => ({ ok: false, reason: "store_error" }) }) }).fetch(await withLen(), env);
  check("direct: quarantine store error → 503 store_unavailable", res.status === 503 && (await res.json()).error.code === "store_unavailable", res.status);
  res = await mk({ quarantine: () => ({ put: async () => ({ ok: false, reason: "immutable_conflict" }) }) }).fetch(await withLen(), env);
  check("direct: quarantine refusal → 409 rejected_by_store", res.status === 409, res.status);
  res = await mk().fetch(await withLen(), env);
  const j6 = await res.json();
  check("direct: header-only batch with an empty registry → 202 (nothing admitted without INT-007 schemas)", res.status === 202 && j6.records === 0, j6);
  let threw = 0;
  for (const bad of [{}, { registry }, { registry, quarantine: null }]) { try { createIngestHandler(bad); } catch { threw++; } }
  check("direct: a handler without registry or quarantine cannot be built", threw === 3);
  check("environment: allowlist is INT-002's bindings and vars, the kill switch and INT-004's verifier secrets only", ALLOWED_ENV.every((n) => /^INTEL_[A-Z_]+$/.test(n)) && !ALLOWED_ENV.some((n) => /HEALTH_DB|PROFILE_CACHE|DEFI_CACHE|^AI$/.test(n)));
  check("environment: no env at all → misconfigured", checkEnvironment(undefined).ok === false);
  check("error codes are fixed strings", ERROR_CODES.every((c) => /^[a-z_]+$/.test(c)));
}

// ---------------------------------------------------------------- contract drift
{
  const m = await import("../tools/intel/lib/ingest.js");
  const c = JSON.parse(fs.readFileSync(path.join(root, "tools/intel/contracts/ingest-api.v1.json"), "utf8"));
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  check("contract: version, route, audience and grant match", c.contract_version === m.CONTRACT_VERSION && c.route.path === m.DEFAULT_PATH && c.audience === m.DEFAULT_AUDIENCE && c.grant === m.SUBMIT_GRANT && same(c.submitters, m.SUBMITTERS), c);
  check("contract: environment allowlist matches", same(c.environment.allowed, m.ALLOWED_ENV), c.environment.allowed);
  check("contract: every error code and its status match", same(c.errors, { ...m.ERROR_STATUS }), c.errors);
  const sig = JSON.parse(fs.readFileSync(path.join(root, "tools/intel/contracts/signed-request.v1.json"), "utf8"));
  check("contract: the INT-018 contract this composes is present", sig && typeof sig === "object");
}

// ---------------------------------------------------------------- part 3: isolation
{
  const src = fs.readFileSync(path.join(root, "tools/intel/lib/ingest.js"), "utf8");
  const imports = [...src.matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1]);
  check("isolation: ingest.js imports only its pipeline siblings", imports.sort().join(",") === "./redaction.js,./signature.js,./validate.js", imports);
  check("isolation: no outbound fetch in ingest.js", !/\bfetch\(/.test(src.replace(/fetch\(request, env\)/g, "")));
  const prod = fs.readdirSync(path.join(root, "worker"), { recursive: true }).filter((f) => /\.m?js$/.test(f));
  check("isolation: production worker/ never imports tools/intel", prod.every((f) => !/tools\/intel/.test(fs.readFileSync(path.join(root, "worker", f), "utf8"))));
  check("isolation: production wrangler.jsonc does not reference the intelligence Worker", !/tools\/intel|INTEL_|defiscoring-intel/.test(fs.readFileSync(path.join(root, "wrangler.jsonc"), "utf8")));
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
