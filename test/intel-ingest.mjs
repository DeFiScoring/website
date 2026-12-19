// INT-013 (#1081): authenticated ingestion Worker.
//
// Part 1 checks token verification in Node. Part 2 runs the real handler in
// a local workerd (Miniflare) with an in-memory R2 bucket, and walks the
// authorization matrix, the body limits, the binding allowlist and the
// no-leak guarantees end to end. Part 3 drives the handler directly for
// what an HTTP client cannot send (a body longer than its Content-Length).
//
// Every key is random bytes generated here; every canary is assembled at run
// time. Nothing is deployed, no Cloudflare account is used, no network.
//
//   node test/intel-ingest.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { parseKeyset, verifyRequestToken, mintToken, b64uEncode, AUDIENCE, MAX_LIFETIME_S } from "../workers/intelligence-ingest/auth.js";
import { createIngestHandler, checkBindings, OBJECT_PREFIX } from "../workers/intelligence-ingest/handler.js";
import { createRegistry } from "../workers/intelligence-ingest/validate.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 400)));
}

// ---------------------------------------------------------------- fixtures
const secretA = crypto.randomBytes(32), secretB = crypto.randomBytes(32), secretR = crypto.randomBytes(48), secretOther = crypto.randomBytes(32);
const keysetJson = JSON.stringify({
  "ci-a": { identity: "ci/github-actions", secret: b64uEncode(secretA), scopes: ["ingest:write"], repositories: ["example-org/example-repo"] },
  "ci-b": { identity: "ci/nightly", secret: b64uEncode(secretB), scopes: ["ingest:write"] },
  "ro-1": { identity: "ci/reader", secret: b64uEncode(secretR), scopes: ["ingest:read"] },
});
const keys = parseKeyset(keysetJson);
const NOW = Math.floor(Date.now() / 1000);
const claims = (o = {}) => ({ iss: "ci/issuer", sub: "ci/github-actions", aud: AUDIENCE, scope: "ingest:write", iat: NOW - 10, exp: NOW + 300, jti: "t-" + crypto.randomUUID(), ...o });
const tok = (o = {}, { kid = "ci-a", secret = secretA, header } = {}) => mintToken({ kid, secret, claims: claims(o), header });
const bearer = async (...a) => "Bearer " + (await tok(...a));
const unsigned = (h, p) => [h, p].map((o) => b64uEncode(new TextEncoder().encode(JSON.stringify(o)))).join(".");

// Canaries, assembled from parts so the repository holds no token-shaped literal.
const AN = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const rnd = (n) => Array.from(crypto.randomBytes(n), (b) => AN[b % AN.length]).join("");
const ghCanary = ["gh", "p_", rnd(36)].join("");
const apiCanary = "Pw" + rnd(20);
const entropyCanary = rnd(20) + "+/" + rnd(20);
const canaries = [ghCanary, apiCanary, entropyCanary, ...[secretA, secretB, secretR].map(b64uEncode)];
const leaked = (s) => canaries.filter((c) => s.includes(c));

const header = (n, o = {}) => JSON.stringify({ record_type: "batch", schema_version: 1, batch_id: "b-" + crypto.randomUUID().slice(0, 8), producer: "synthetic-collector",
  created_at: "2026-12-19T10:00:00Z", record_count: n, source_repository: "example-org/example-repo", source_commit: "0123456789abcdef0123456789abcdef01234567", ...o });
const rec = (id, o = {}) => JSON.stringify({ record_type: "synthetic_case", schema_version: 1, record_id: id, name: "case " + id, outcome: "passed", duration_ms: 5, ...o });
const batch = (recs, h = {}) => [header(recs.length, h), ...recs].join("\n") + "\n";

// ---------------------------------------------------------------- part 1: tokens
{
  const v = (auth, o) => verifyRequestToken(auth, keys, { now: NOW, ...o });
  let r = await v(await bearer());
  check("token: valid token → identity from the key, not the claim", r.ok && r.identity === "ci/github-actions" && r.repositories.has("example-org/example-repo"), r);
  const matrix = [
    ["missing header", null, 401, "missing_token"],
    ["empty header", "", 401, "missing_token"],
    ["not bearer", "Basic abc", 401, "invalid_token"],
    ["two parts", "Bearer a.b", 401, "invalid_token"],
    ["oversized", "Bearer " + "a".repeat(5000) + ".b.c", 401, "invalid_token"],
    ["alg none", "Bearer " + unsigned({ alg: "none", kid: "ci-a" }, claims()) + ".", 401, "invalid_token"],
    ["alg none with sig part", "Bearer " + unsigned({ alg: "none", kid: "ci-a" }, claims()) + ".AAAA", 401, "unsupported_algorithm"],
    ["alg RS256", await bearer({}, { header: { alg: "RS256" } }), 401, "unsupported_algorithm"],
    ["extra header field (jku)", await bearer({}, { header: { jku: "https://attacker.invalid/k" } }), 401, "invalid_token"],
    ["unknown kid", await bearer({}, { kid: "nope" }), 401, "unknown_key"],
    ["signed with another key", await bearer({}, { secret: secretOther }), 401, "bad_signature"],
    ["kid of B, signed with A", await bearer({ sub: "ci/nightly" }, { kid: "ci-b" }), 401, "bad_signature"],
    ["wrong audience", await bearer({ aud: "api.defiscoring" }), 401, "wrong_audience"],
    ["audience as array", await bearer({ aud: [AUDIENCE] }), 401, "wrong_audience"],
    ["identity not the key's", await bearer({ sub: "ci/nightly" }), 401, "identity_mismatch"],
    ["no jti", await bearer({ jti: undefined }), 401, "invalid_token"],
    ["expired", await bearer({ iat: NOW - 1000, exp: NOW - 400 }), 401, "expired"],
    ["issued in the future", await bearer({ iat: NOW + 600, exp: NOW + 700 }), 401, "not_yet_valid"],
    ["nbf in the future", await bearer({ nbf: NOW + 600 }), 401, "not_yet_valid"],
    ["lifetime too long", await bearer({ exp: NOW - 10 + MAX_LIFETIME_S + 1 }), 401, "lifetime_too_long"],
    ["exp before iat", await bearer({ iat: NOW, exp: NOW - 1 }), 401, "lifetime_too_long"],
    ["non-integer exp", await bearer({ exp: "soon" }), 401, "invalid_token"],
    ["no scope claim", await bearer({ scope: undefined }), 403, "insufficient_scope"],
    ["read scope only", await bearer({ scope: "ingest:read" }), 403, "insufficient_scope"],
    ["scope prefix trick", await bearer({ scope: "ingest:writer" }), 403, "insufficient_scope"],
    ["key without write scope", await bearer({ sub: "ci/reader" }, { kid: "ro-1", secret: secretR }), 403, "insufficient_scope"],
  ];
  for (const [name, auth, status, code] of matrix) {
    r = await v(auth);
    check(`token: ${name} → ${status} ${code}`, !r.ok && r.status === status && r.code === code, r);
  }
  const t = await tok();
  const [h, p, s] = t.split(".");
  const flip = (x) => x.slice(0, -2) + (x.at(-2) === "A" ? "B" : "A") + x.at(-1);
  r = await v(`Bearer ${h}.${b64uEncode(new TextEncoder().encode(JSON.stringify(claims({ sub: "ci/nightly" }))))}.${s}`);
  check("token: payload swapped under a valid signature → bad_signature", !r.ok && r.code === "bad_signature", r);
  r = await v(`Bearer ${h}.${p}.${flip(s)}`);
  check("token: one signature character changed → bad_signature", !r.ok && r.code === "bad_signature", r);
  r = await v(`Bearer ${h}.${p}.${s}`, { now: NOW + 350 });
  check("token: within skew of exp still valid; after skew expired", r.ok && !(await v(`Bearer ${h}.${p}.${s}`, { now: NOW + 361 })).ok, r);
  // Codes never contain token material.
  check("token: failure results hold only status and code", matrix.length > 0 && Object.keys(await v("Bearer x.y.z")).sort().join(",") === "code,ok,status");

  const bad = [
    ["missing", undefined, "keyset_missing"], ["empty object", "{}", "keyset_missing"], ["not JSON", "{", "keyset_invalid"], ["array", "[]", "keyset_invalid"],
    ["short secret", JSON.stringify({ k: { identity: "x", secret: b64uEncode(crypto.randomBytes(16)), scopes: [] } }), "keyset_weak_secret"],
    ["bad kid", JSON.stringify({ "k k": { identity: "x", secret: b64uEncode(secretA), scopes: [] } }), "keyset_invalid"],
    ["no identity", JSON.stringify({ k: { secret: b64uEncode(secretA), scopes: [] } }), "keyset_invalid"],
    ["bad repository", JSON.stringify({ k: { identity: "x", secret: b64uEncode(secretA), scopes: [], repositories: ["nope"] } }), "keyset_invalid"],
  ];
  for (const [name, raw, code] of bad) {
    let m = null; try { parseKeyset(raw); } catch (e) { m = e.message; }
    check(`keyset: ${name} → ${code}`, m === code, m);
  }
  let msg = ""; try { parseKeyset(JSON.stringify({ k: { identity: "x", secret: "!!" + b64uEncode(secretA), scopes: [] } })); } catch (e) { msg = e.message; }
  check("keyset: error messages never contain key material", !msg.includes(b64uEncode(secretA)) && /^keyset_/.test(msg), msg);
}

// ---------------------------------------------------------------- bindings
{
  const bucket = { put() {}, head() {} };
  const base = { INTEL_INGEST_KEYS: keysetJson, INTEL_QUARANTINE: bucket };
  check("bindings: required set → ok", checkBindings(base).ok);
  check("bindings: optional environment accepted", checkBindings({ ...base, INTEL_INGEST_ENV: "local" }).ok);
  for (const [name, env, code] of [
    ["production D1 attached", { ...base, DB: {} }, "unexpected_binding"],
    ["KV attached", { ...base, CACHE: {} }, "unexpected_binding"],
    ["AI attached", { ...base, AI: {} }, "unexpected_binding"],
    ["a production env name", { ...base, INTEL_INGEST_ENV: "production" }, "invalid_binding"],
    ["no bucket", { INTEL_INGEST_KEYS: keysetJson }, "missing_binding"],
    ["no keys", { INTEL_QUARANTINE: bucket }, "missing_binding"],
    ["bucket is not a bucket", { ...base, INTEL_QUARANTINE: "x" }, "invalid_binding"],
    ["weak keyset", { ...base, INTEL_INGEST_KEYS: JSON.stringify({ k: { identity: "x", secret: "AAAA", scopes: [] } }) }, "keyset_weak_secret"],
  ]) {
    const r = checkBindings(env);
    check(`bindings: ${name} → ${code}`, !r.ok && r.code === code, r);
  }
}

// ---------------------------------------------------------------- part 2: workerd
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "intel-ingest-"));
const out = path.join(dir, "entry.js"), outReal = path.join(dir, "real.js");
await build({ entryPoints: [path.join(root, "test/fixtures/intel/ingest/entry.js")], bundle: true, format: "esm", outfile: out, platform: "neutral", logLevel: "silent" });
await build({ entryPoints: [path.join(root, "workers/intelligence-ingest/worker.js")], bundle: true, format: "esm", outfile: outReal, platform: "neutral", logLevel: "silent" });
const outbound = [];
const mfFor = (scriptPath, bindings = {}, extra = {}) => new Miniflare(convertV4MiniflareOptions({
  modules: true, modulesRoot: dir, scriptPath, compatibilityDate: "2026-01-01",
  cf: false, // no cf.json download: the run stays offline
  r2Buckets: ["INTEL_QUARANTINE"], bindings: { INTEL_INGEST_KEYS: keysetJson, INTEL_INGEST_ENV: "test", ...bindings },
  // The Worker has no business on the network: any outbound fetch is recorded and refused.
  outboundService: (req) => { outbound.push(req.url); return new Response("blocked", { status: 503 }); },
  ...extra,
}));

const NDJSON = "application/x-ndjson";
const post = (mf, body, auth, h = {}) => mf.dispatchFetch("http://ingest.invalid/v1/batches", { method: "POST", body, headers: { "content-type": NDJSON, ...(auth ? { authorization: auth } : {}), ...h } });
const ctl = async (mf, p) => (await mf.dispatchFetch("http://test-control.invalid" + p)).json();

let mf = mfFor(out);
try {
  let res = await mf.dispatchFetch("http://ingest.invalid/healthz");
  check("workerd: /healthz 200 with request id", res.status === 200 && /^[0-9a-f-]{36}$/.test(res.headers.get("x-request-id")), res.status);
  await res.arrayBuffer();
  res = await mf.dispatchFetch("http://ingest.invalid/v1/other"); await res.arrayBuffer();
  check("workerd: unknown path 404", res.status === 404);
  res = await mf.dispatchFetch("http://ingest.invalid/v1/batches"); await res.arrayBuffer();
  check("workerd: GET on batches 405 with Allow", res.status === 405 && res.headers.get("allow") === "POST");

  const good = batch([rec("r-1")]);
  const authCases = [
    ["anonymous", null, 401],
    ["malformed", "Bearer nope", 401],
    ["wrong audience", await bearer({ aud: "other" }), 401],
    ["expired", await bearer({ iat: NOW - 1000, exp: NOW - 500 }), 401],
    ["identity mismatch", await bearer({ sub: "ci/nightly" }), 401],
    ["unknown key", await bearer({}, { kid: "ghost" }), 401],
    ["wrong scope", await bearer({ scope: "ingest:read" }), 403],
    ["read-only key", await bearer({ sub: "ci/reader" }, { kid: "ro-1", secret: secretR }), 403],
    ["repository not allowed for key", await bearer(), 403, batch([rec("r-1")], { source_repository: "example-org/other-repo" })],
  ];
  for (const [name, auth, status, body = good] of authCases) {
    res = await post(mf, body, auth);
    const j = await res.json();
    const expect = status === 401 ? "unauthorized" : "forbidden";
    check(`workerd auth: ${name} → ${status} ${expect}, nothing stored`, res.status === status && j.error.code === expect && Object.keys(j.error).length === 1 && (await ctl(mf, "/list")).length === 0, { s: res.status, j });
    if (status === 401) check(`workerd auth: ${name} → WWW-Authenticate set`, res.headers.get("www-authenticate") === 'Bearer realm="intelligence-ingest"');
  }

  const auth = await bearer();
  res = await post(mf, good, auth, { "content-type": "application/json" }); await res.arrayBuffer();
  check("workerd: wrong content type → 415", res.status === 415);
  res = await post(mf, "x".repeat(70000), auth); await res.arrayBuffer();
  check("workerd: declared length over the limit → 413 before reading", res.status === 413);
  const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(good)); c.close(); } });
  res = await mf.dispatchFetch("http://ingest.invalid/v1/batches", { method: "POST", body: stream, duplex: "half", headers: { "content-type": NDJSON, authorization: auth } }); await res.arrayBuffer();
  check("workerd: no Content-Length (chunked) → 411", res.status === 411, res.status);

  res = await post(mf, header(1) + "\n" + `{"record_type":"synthetic_case","name":"${ghCanary}",` + "\n", auth);
  let j = await res.json();
  check("workerd: invalid batch → 422 with code, line and field path only", res.status === 422 && j.error.code === "invalid_batch" && j.error.reason === "json_syntax" && j.error.line === 2 && !JSON.stringify(j).includes(ghCanary), j);
  res = await post(mf, batch([rec("r-1", { surprise: ghCanary })]), auth);
  j = await res.json();
  check("workerd: unknown field → 422, field name not echoed", res.status === 422 && j.error.reason === "unknown_field" && j.error.path === "<key>" && leaked(JSON.stringify(j)).length === 0, j);
  check("workerd: rejected batches store nothing", (await ctl(mf, "/list")).length === 0);

  const body = batch([
    rec("clean-1"),
    rec("secret-1", { log: `push failed with ${ghCanary}` }),
    rec("field-1", { api_key: apiCanary }),
    rec("uncertain-1", { log: `blob ${entropyCanary}` }),
    rec("personal-1", { log: "owner maintainer@corp-mail.io" }),
  ]);
  res = await post(mf, body, auth);
  j = await res.json();
  check("workerd: valid batch → 202 with per-disposition counts", res.status === 202 && j.records === 5 && j.accepted === 1 && j.accepted_redacted === 3 && j.quarantined === 1 && j.duplicate === false, j);
  const sha = crypto.createHash("sha256").update(body).digest("hex");
  check("workerd: object key is content-addressed (sha256 of the body)", j.object_key === `${OBJECT_PREFIX}${sha}.json`, j.object_key);
  const stored = await (await mf.dispatchFetch("http://test-control.invalid/object?key=" + encodeURIComponent(j.object_key))).text();
  const doc = JSON.parse(stored);
  check("workerd: stored document names identity, contracts and token id", doc.identity === "ci/github-actions" && doc.contract === "intel-ingest-api/1" && /^t-/.test(doc.token_id) && doc.batch_sha256 === sha && doc.environment === "test", doc);
  check("workerd: stored records are redacted; no canary in the bucket", leaked(stored).length === 0 && stored.includes("[REDACTED:github_token]") && stored.includes("[REDACTED:secret_field]") && !stored.includes("corp-mail.io"), leaked(stored));
  check("workerd: dispositions recorded per record", doc.records.map((r) => r.disposition).join(",") === "accept,accept_redacted,accept_redacted,quarantine,accept_redacted", doc.records.map((r) => r.disposition));
  check("workerd: the stored document has a fixed shape (no raw body field)", Object.keys(doc).sort().join(",") === "batch_sha256,classification_contract,contract,environment,header,identity,received_at,records,request_id,summary,token_id,validation_contract", Object.keys(doc));

  res = await post(mf, body, await bearer());
  j = await res.json();
  check("workerd: identical batch again → 200 duplicate, one object", res.status === 200 && j.duplicate === true && (await ctl(mf, "/list")).length === 1, j);

  res = await post(mf, batch([rec("n-1")]), await bearer({ sub: "ci/nightly" }, { kid: "ci-b", secret: secretB }));
  j = await res.json();
  check("workerd: a key without a repository list may write any repository", res.status === 202, j);

  const logs = await ctl(mf, "/logs");
  const all = logs.join("\n");
  check(`workerd logs: one structured line per request (${logs.length})`, logs.length >= 20 && logs.every((l) => JSON.parse(l).event === "ingest.request"), logs.slice(0, 2));
  check("workerd logs: accepted batches log their object key, nothing dropped", logs.map((l) => JSON.parse(l)).filter((e) => e.status === 202).every((e) => e.object_key?.startsWith(OBJECT_PREFIX) && !("dropped_fields" in e)), logs.filter((l) => l.includes('"status":202')));
  check("workerd logs: precise auth reasons are logged, not returned", all.includes('"code":"wrong_audience"') && all.includes('"code":"identity_mismatch"') && all.includes('"code":"repository_not_allowed"'));
  check("workerd logs: no canary, key or token reached the log", leaked(all).length === 0 && !/eyJ[A-Za-z0-9_-]{10,}/.test(all), leaked(all));
  check("workerd: the Worker made no outbound request", outbound.length === 0, outbound);
} finally {
  await mf.dispose();
}

// Binding allowlist in the runtime: a production-looking binding stops everything.
for (const [name, extra] of [
  ["extra D1 binding", { d1Databases: ["DB"] }],
  ["extra KV binding", { kvNamespaces: ["CACHE"] }],
  ["extra second bucket", { r2Buckets: ["INTEL_QUARANTINE", "PROD_ASSETS"] }],
]) {
  mf = mfFor(out, {}, extra);
  try {
    let res = await mf.dispatchFetch("http://ingest.invalid/healthz");
    const a = await res.json();
    res = await post(mf, batch([rec("r-1")]), await bearer());
    const b = await res.json();
    check(`workerd bindings: ${name} → 503 misconfigured on every route`, a.error?.code === "misconfigured" && res.status === 503 && b.error.code === "misconfigured", { a, b });
  } finally { await mf.dispose(); }
}
mf = mfFor(out, { INTEL_INGEST_KEYS: "" });
try {
  const res = await post(mf, batch([rec("r-1")]), await bearer()); await res.arrayBuffer();
  check("workerd bindings: empty keyset → 503", res.status === 503);
} finally { await mf.dispose(); }

// The deployable entry: no record schemas until INT-007, so nothing but a
// header-only batch is admitted.
mf = mfFor(outReal);
try {
  let res = await post(mf, batch([]), await bearer());
  let j = await res.json();
  check("real entry: header-only batch → 202", res.status === 202 && j.records === 0, j);
  res = await post(mf, batch([rec("r-1")]), await bearer());
  j = await res.json();
  check("real entry: any record → 422 unsupported_schema (no INT-007 schemas yet)", res.status === 422 && j.error.reason === "unsupported_schema", j);
} finally { await mf.dispose(); }
fs.rmSync(dir, { recursive: true, force: true });

// ---------------------------------------------------------------- part 3: direct
{
  const registry = createRegistry().freeze();
  const objects = new Map();
  const bucket = { async head(k) { return objects.get(k) ? {} : null; }, async put(k, v) { objects.set(k, v); } };
  const env = { INTEL_INGEST_KEYS: keysetJson, INTEL_QUARANTINE: bucket };
  const lines = [];
  const h = createIngestHandler({ registry, limits: { maxBatchBytes: 1024 }, sink: (l) => lines.push(l) });
  // A body longer than its declared length: the running cap still stops it.
  const big = new TextEncoder().encode("x".repeat(4096));
  const req = { url: "http://ingest.invalid/v1/batches", method: "POST", headers: new Headers({ "content-type": NDJSON, "content-length": "10", authorization: await bearer() }),
    body: new ReadableStream({ start(c) { for (let i = 0; i < 8; i++) c.enqueue(big); c.close(); } }) };
  const res = await h.fetch(req, env);
  check("direct: body longer than Content-Length → 413 by the running cap", res.status === 413 && objects.size === 0, res.status);
  for (const [name, cl, status] of [["non-numeric length", "12abc", 400], ["negative length", "-1", 400], ["huge length", "99999999999", 400]]) {
    const r = await h.fetch({ url: req.url, method: "POST", headers: new Headers({ "content-type": NDJSON, "content-length": cl, authorization: await bearer() }), body: null }, env);
    check(`direct: ${name} → ${status}`, r.status === status, r.status);
  }
  let threw = false; try { createIngestHandler({}); } catch { threw = true; }
  check("direct: a handler without a registry cannot be built", threw);
}

// ---------------------------------------------------------------- isolation
{
  const dirp = path.join(root, "workers/intelligence-ingest");
  for (const f of ["validate.js", "classify.js", "auth.js"]) {
    const src = fs.readFileSync(path.join(dirp, f), "utf8");
    check(`isolation: ${f} imports nothing`, !/^\s*import\s/m.test(src) && !/\brequire\(|\bimport\(/.test(src));
  }
  for (const [f, n] of [["handler.js", 3], ["worker.js", 1]]) {
    const w = fs.readFileSync(path.join(dirp, f), "utf8");
    const imports = [...w.matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1]);
    check(`isolation: ${f} imports only its siblings`, imports.length === n && imports.every((i) => /^\.\/[a-z]+\.js$/.test(i)), imports);
  }
  check("isolation: no outbound fetch in the ingestion modules", fs.readdirSync(dirp).every((f) => !/\bfetch\(/.test(fs.readFileSync(path.join(dirp, f), "utf8").replace(/async fetch\(/g, ""))));
  const prod = fs.readdirSync(path.join(root, "worker"), { recursive: true }).filter((f) => /\.m?js$/.test(f));
  check("isolation: production worker/ never imports the ingestion Worker", prod.every((f) => !fs.readFileSync(path.join(root, "worker", f), "utf8").includes("intelligence-ingest")));
  const wr = fs.readFileSync(path.join(root, "wrangler.jsonc"), "utf8");
  check("isolation: production wrangler config does not reference it", !/intelligence|INTEL_/.test(wr));
  check("isolation: no deploy config ships with it (INT-002 owns that)", !fs.readdirSync(dirp).some((f) => /wrangler|\.toml$/.test(f)));
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
