// INT-013 (#1081): authenticated ingestion endpoint for the internal
// engineering intelligence system. Not customer-facing; not part of the
// production Worker in worker/ (which never imports this directory).
//
//   POST /v1/batches   Authorization: Bearer <token>   Content-Type: application/x-ndjson
//   GET  /healthz
//
// This file is the handler; worker.js is the deployable entry (workerd only
// accepts handlers as an entry module's exports).
//
// Order of checks, each failing closed before the next runs:
//   1. bindings: only the allowlisted bindings may exist, and the required
//      ones must be present and well formed (503 otherwise);
//   2. route and method (404 / 405);
//   3. token: scoped machine identity, see auth.js (401 / 403);
//   4. content type (415), declared length (411 / 413);
//   5. body read with a running byte cap, whatever the declared length (413);
//   6. strict validation, see validate.js (422);
//   7. the batch's source repository must be one the key may write (403);
//   8. classification and redaction, see classify.js;
//   9. one content-addressed object in the quarantine bucket, holding
//      redacted records only (202). The raw body is never stored or logged.
//
// Responses carry a request id and a fixed error code, never request content.
// Logs go through classify.js's createLogger: allowlisted identifier fields
// only.
//
// Live resources (the bucket, the key secret, a route) belong to INT-002
// (#1070) and INT-004 (#1072). Nothing here provisions or deploys anything.

import { validateBatch, createRegistry, resolveLimits, CONTRACT_VERSION as VALIDATION_CONTRACT } from "./validate.js";
import { classifyRecord, createLogger, CONTRACT_VERSION as CLASSIFICATION_CONTRACT } from "./classify.js";
import { parseKeyset, verifyRequestToken, SCOPE_WRITE } from "./auth.js";

export const CONTRACT_VERSION = "intel-ingest-api/1";
export const REQUIRED_BINDINGS = Object.freeze(["INTEL_INGEST_KEYS", "INTEL_QUARANTINE"]);
export const OPTIONAL_BINDINGS = Object.freeze(["INTEL_INGEST_ENV"]);
const ALLOWED_BINDINGS = new Set([...REQUIRED_BINDINGS, ...OPTIONAL_BINDINGS]);
const ENVIRONMENTS = new Set(["local", "test", "staging"]);
const CONTENT_TYPES = new Set(["application/x-ndjson", "application/jsonl", "application/jsonlines"]);
export const OBJECT_PREFIX = "intake/v1/";

const json = (status, body, requestId, extra = {}) =>
  new Response(JSON.stringify({ ...body, request_id: requestId }), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", "x-request-id": requestId, "x-content-type-options": "nosniff", ...extra },
  });
const err = (status, code, requestId, more = {}, extra) => json(status, { error: { code, ...more } }, requestId, extra);

/**
 * Check the environment before serving anything. Returns {ok, code, keys}.
 * A binding that is not on the allowlist (a production database, a KV
 * namespace, an AI binding, a second bucket) makes the Worker refuse to run:
 * it must be impossible to deploy this with production bindings attached.
 */
export function checkBindings(env) {
  const names = Object.keys(env || {});
  if (names.some((n) => !ALLOWED_BINDINGS.has(n))) return { ok: false, code: "unexpected_binding" };
  if (REQUIRED_BINDINGS.some((n) => env[n] == null)) return { ok: false, code: "missing_binding" };
  const q = env.INTEL_QUARANTINE;
  if (typeof q.put !== "function" || typeof q.head !== "function") return { ok: false, code: "invalid_binding" };
  if (env.INTEL_INGEST_ENV !== undefined && !ENVIRONMENTS.has(env.INTEL_INGEST_ENV)) return { ok: false, code: "invalid_binding" };
  try {
    return { ok: true, keys: parseKeyset(env.INTEL_INGEST_KEYS) };
  } catch (e) {
    return { ok: false, code: /^keyset_[a-z_]+$/.test(e.message) ? e.message : "keyset_invalid" };
  }
}

async function readCapped(body, cap) {
  if (!body) return { ok: true, bytes: new Uint8Array() };
  const reader = body.getReader();
  const chunks = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > cap) { try { await reader.cancel(); } catch {} return { ok: false }; }
    chunks.push(value);
  }
  const out = new Uint8Array(n);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.byteLength; }
  return { ok: true, bytes: out };
}

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

/**
 * Build the handler. opts.registry: the frozen record-schema registry
 * (INT-007 schemas; tests pass a synthetic one). opts.limits: validation
 * limit overrides. opts.now(): ms clock. opts.sink: log sink.
 */
export function createIngestHandler({ registry, limits, now = () => Date.now(), sink = (l) => console.log(l), allow = [] } = {}) {
  if (!registry) throw new TypeError("createIngestHandler needs a registry");
  const lim = resolveLimits(limits);
  const log = createLogger(sink);

  return {
    async fetch(request, env) {
      const t0 = now();
      const requestId = crypto.randomUUID();
      const done = (res, fields = {}) => {
        log("ingest.request", { request_id: requestId, status: res.status, duration_ms: now() - t0, ...fields });
        return res;
      };

      const b = checkBindings(env);
      if (!b.ok) return done(err(503, "misconfigured", requestId), { code: b.code });

      const url = new URL(request.url);
      if (url.pathname === "/healthz") {
        if (request.method !== "GET") return done(err(405, "method_not_allowed", requestId, {}, { allow: "GET" }));
        return done(json(200, { ok: true, contract: CONTRACT_VERSION }, requestId));
      }
      if (url.pathname !== "/v1/batches") return done(err(404, "not_found", requestId));
      if (request.method !== "POST") return done(err(405, "method_not_allowed", requestId, {}, { allow: "POST" }));

      // The client sees "unauthorized"/"forbidden" only; the precise reason
      // is logged (a fixed code), so a caller cannot probe which kids exist.
      const auth = await verifyRequestToken(request.headers.get("authorization"), b.keys, { now: Math.floor(now() / 1000), scope: SCOPE_WRITE });
      if (!auth.ok) {
        const res = auth.status === 403 ? err(403, "forbidden", requestId) : err(401, "unauthorized", requestId, {}, { "www-authenticate": 'Bearer realm="intelligence-ingest"' });
        return done(res, { code: auth.code });
      }
      const who = { identity: auth.identity };

      const ct = (request.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
      if (!CONTENT_TYPES.has(ct)) return done(err(415, "unsupported_media_type", requestId), who);
      const cl = request.headers.get("content-length");
      if (cl === null) return done(err(411, "length_required", requestId), who);
      if (!/^\d{1,10}$/.test(cl)) return done(err(400, "bad_content_length", requestId), who);
      if (Number(cl) > lim.maxBatchBytes) return done(err(413, "batch_too_large", requestId), { ...who, bytes: Number(cl) });

      const body = await readCapped(request.body, lim.maxBatchBytes);
      if (!body.ok) return done(err(413, "batch_too_large", requestId), who);

      const v = validateBatch(body.bytes, { registry, limits: lim });
      if (!v.ok) {
        const { code, line, path } = v.error;
        return done(err(422, "invalid_batch", requestId, { reason: code, line, path, contract: VALIDATION_CONTRACT }), { ...who, code, line, path });
      }
      if (auth.repositories && !auth.repositories.has(v.header.source_repository)) {
        return done(err(403, "forbidden", requestId), { ...who, code: "repository_not_allowed" });
      }

      const classified = v.records.map((r) => {
        const c = classifyRecord(r, { allow });
        return { record_type: r.record_type, record_id: r.record_id, class: c.class, disposition: c.disposition, findings: c.findings, value: c.value };
      });
      const count = (d) => classified.filter((c) => c.disposition === d).length;
      const summary = { records: classified.length, accepted: count("accept"), accepted_redacted: count("accept_redacted"), quarantined: count("quarantine") };

      // Content-addressed: the same batch bytes always land on the same key,
      // so a retry never creates a second object and never overwrites one.
      const digest = hex(await crypto.subtle.digest("SHA-256", body.bytes));
      const key = `${OBJECT_PREFIX}${digest}.json`;
      const existing = await env.INTEL_QUARANTINE.head(key);
      if (existing) {
        return done(json(200, { batch_id: v.header.batch_id, object_key: key, duplicate: true, ...summary }, requestId), { ...who, batch_id: v.header.batch_id, object_key: key, records: summary.records });
      }
      const doc = {
        contract: CONTRACT_VERSION,
        validation_contract: VALIDATION_CONTRACT,
        classification_contract: CLASSIFICATION_CONTRACT,
        request_id: requestId,
        identity: auth.identity,
        token_id: auth.jti,
        received_at: new Date(now()).toISOString(),
        batch_sha256: digest,
        environment: env.INTEL_INGEST_ENV || "unset",
        header: v.header,
        summary,
        records: classified,
      };
      await env.INTEL_QUARANTINE.put(key, JSON.stringify(doc), {
        httpMetadata: { contentType: "application/json" },
        customMetadata: { contract: CONTRACT_VERSION, identity: auth.identity, request_id: requestId },
      });
      return done(json(202, { batch_id: v.header.batch_id, object_key: key, duplicate: false, ...summary }, requestId),
        { ...who, batch_id: v.header.batch_id, object_key: key, records: summary.records, quarantined: summary.quarantined, bytes: v.bytes });
    },
  };
}

// The deployable entry is worker.js. Until INT-007 (#1075) registers the
// record schemas, its registry is empty: a header-only batch is accepted and
// any record is refused as unsupported_schema. Nothing is admitted by default.
export const SCHEMAS = createRegistry().freeze();
