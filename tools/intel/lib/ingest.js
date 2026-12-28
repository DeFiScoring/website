// tools/intel/lib/ingest.js — authenticated ingestion endpoint of the internal
// engineering intelligence Worker (INT-013, #1081; intel.ingest-api.v1).
// ----------------------------------------------------------------------------
// Internal only: not customer-facing, no route on defiscoring.com, and never
// imported by the production Worker (worker/). It composes the pipeline's
// contracts and adds nothing of its own to authentication or storage:
//
//   signed request   INT-018 (#1086)  ./signature.js   verifyRequest
//   identity/grant   INT-004 (#1072)  only "collector" holds ingest.submit
//   kill switch      INT-006 (#1074)  INTEL_INGEST_STATE must be "enabled"
//   bindings         INT-002 (#1070)  bindings.v1 names; INTEL_INGEST_ENABLED "1"
//   payload          INT-014 (#1082)  ./validate.js    validateBatch
//   classification   INT-015 (#1083)  ./redaction.js   classifyRecord, createLogger
//   storage          INT-016 (#1084)  ./quarantine.js  create-only put + provenance
//
//   POST /ingest   (application/x-ndjson, Content-Length, x-intel-* signed headers)
//
// Order, each step failing closed before the next:
//   1. environment: only allowlisted bindings, an INT-004 INTEL_ENVIRONMENT,
//      ingestion enabled and the kill switch "enabled"          → 503
//   2. route and method                                         → 404 / 405
//   3. signature headers present (cheap, before reading a byte) → 401
//   4. content type, declared length                            → 415 / 411 / 400 / 413
//   5. body read under a running byte cap                       → 413
//   6. signature, audience, window, body digest, nonce          → 401 (503 if
//      the verifier is misconfigured or its nonce store is down)
//   7. identity holds ingest.submit (collector only)            → 403
//   8. queue backpressure and per-identity quota (INT-006,
//      injected)                                                → 429 / 503
//   9. strict validation; provenance fields present             → 422
//  10. classification: customer data refuses the batch; a known
//      credential format in the header refuses it too            → 422
//  11. credentials are removed: every restricted record is replaced by its
//      redacted copy, and the result is validated and classified again
//      (owner decision 2026-12-22, CI24-05)                      → 422
//  12. create-only write to quarantine, with provenance bound to the
//      authenticated key. A batch without a credential is stored as the
//      exact signed bytes                                        → 202 / 200
//  13. the work is queued (injected). When that fails the batch
//      is already stored; the collector signs and sends it again → 503
//
// The response and the log carry a request id and fixed codes only. Bytes are
// never logged or returned; a 401 never says why (the reason is logged).
// ----------------------------------------------------------------------------

import { verifyRequest, HEADERS as SIG_HEADERS } from "./signature.js";
import { validateBatch, resolveLimits, CONTRACT_VERSION as VALIDATION_CONTRACT } from "./validate.js";
import { classifyRecord, createLogger, CONTRACT_VERSION as REDACTION_CONTRACT } from "./redaction.js";

export const CONTRACT_VERSION = "intel-ingest-api/4";
export const DEFAULT_AUDIENCE = "intel-ingest";
export const DEFAULT_PATH = "/ingest";
export const SUBMIT_GRANT = "ingest.submit";
// INT-004: the only identity granted ingest.submit.
/** The collector recorded for a batch whose stored bytes nobody signed: ingest says who sent it, but cannot show it. */
export const UNVERIFIED = "unverified";
export const SUBMITTERS = Object.freeze(["collector"]);

// What the ingest Worker may hold (T17): the quarantine bucket, the queue's
// producer, its vars and the collectors' public keys. Anything else in env
// (the intel database, the evidence bucket, a production binding) means it was
// deployed with the wrong config: refuse all.
export const ALLOWED_ENV = Object.freeze([
  "INTEL_QUARANTINE", "INTEL_PROCESSING",
  "INTEL_ENVIRONMENT", "INTEL_INGEST_ENABLED", "INTEL_INGEST_STATE",
  "INTEL_COLLECTOR_VERIFY_KEYS",
]);
const ALLOWED = new Set(ALLOWED_ENV);
// INT-004 environments (identities.v1.json); any other value is a wrong config.
export const ENVIRONMENTS = Object.freeze(["intel-local", "intel-staging", "intel-production"]);
const CONTENT_TYPES = new Set(["application/x-ndjson", "application/jsonl"]);

export const ERROR_STATUS = Object.freeze({
  misconfigured: 503, ingest_disabled: 503, not_found: 404, method_not_allowed: 405,
  unauthorized: 401, forbidden: 403, unsupported_media_type: 415, length_required: 411,
  bad_content_length: 400, batch_too_large: 413, too_many_requests: 429, overloaded: 503, invalid_batch: 422,
  missing_provenance: 422, customer_data: 422, credential_in_header: 422, not_redactable: 422, store_unavailable: 503, rejected_by_store: 409,
});
export const ERROR_CODES = Object.freeze(Object.keys(ERROR_STATUS));

/** Step 1: is this env one we may serve? */
export function checkEnvironment(env) {
  if (env == null || typeof env !== "object") return { ok: false, code: "misconfigured", reason: "no_env" };
  if (Object.keys(env).some((n) => !ALLOWED.has(n))) return { ok: false, code: "misconfigured", reason: "unexpected_binding" };
  if (!ENVIRONMENTS.includes(env.INTEL_ENVIRONMENT)) return { ok: false, code: "misconfigured", reason: "wrong_environment" };
  const q = env.INTEL_QUARANTINE;
  if (!q || typeof q.put !== "function" || typeof q.get !== "function") return { ok: false, code: "misconfigured", reason: "no_quarantine" };
  if (typeof env.INTEL_PROCESSING?.send !== "function") return { ok: false, code: "misconfigured", reason: "no_queue" };
  if (env.INTEL_INGEST_ENABLED !== "1") return { ok: false, code: "ingest_disabled", reason: "ingest_not_enabled" };
  // INT-006: any value but exactly "enabled" (missing, drain, stopped, typo) stops submissions.
  if (env.INTEL_INGEST_STATE !== "enabled") return { ok: false, code: "ingest_disabled", reason: "kill_switch" };
  return { ok: true };
}

const MAX_PASSES = 4;
/**
 * The bytes to store. Lines without a credential are kept byte for byte; a
 * restricted record becomes its redacted copy. Redaction repeats until a pass
 * finds nothing new, because one replacement can expose the next match.
 */
function redactBatch(bytes, classified, { registry, limits, allow }) {
  if (!classified.some((c) => c.disposition === "quarantine")) return { ok: true, bytes, exact: true };
  const lines = new TextDecoder().decode(bytes).split("\n");
  let changed = false;
  for (const [i, first] of classified.entries()) {
    if (first.disposition !== "quarantine") continue;
    let c = first, passes = 1;
    while (c.findings.some((f) => f.action !== "none" && f.class === "restricted")) {
      if (passes++ > MAX_PASSES) return { ok: false, line: i + 2, path: "", detector: "unstable" };
      c = classifyRecord(c.value, { allow });
    }
    // Nothing was found beyond markers it already had: keep its bytes.
    if (passes > 1) { lines[i + 1] = JSON.stringify(c.value); changed = true; }
  }
  if (!changed) return { ok: true, bytes, exact: true };
  const out = new TextEncoder().encode(lines.join("\n"));
  // A marker must still satisfy the record's schema, or no reader could open the batch.
  const v = validateBatch(out, { registry, limits });
  if (!v.ok) return { ok: false, line: v.error.line, path: v.error.path, detector: v.error.code };
  return { ok: true, bytes: out, exact: false };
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

/**
 * One request's answers: { finish(status, body, fields), refuse(code, extra, fields) }.
 * Every answer of the Worker is made here, so each one has a request id, the
 * response headers and exactly one log line.
 */
export function createResponder({ now = () => Date.now(), sink = (l) => console.log(l) } = {}) {
  const log = createLogger(sink);
  const t0 = now();
  const requestId = crypto.randomUUID();
  const finish = (status, body, fields = {}, retryAfter = null) => {
    log("ingest.request", { request_id: requestId, status, duration_ms: now() - t0, contract: CONTRACT_VERSION, ...fields });
    const headers = { "content-type": "application/json", "cache-control": "no-store", "x-request-id": requestId, "x-content-type-options": "nosniff" };
    if (status === 401) headers["www-authenticate"] = 'IntelSignature realm="intel-ingest"';
    if (status === 405) headers.allow = "POST";
    if (Number.isSafeInteger(retryAfter) && retryAfter > 0) headers["retry-after"] = String(retryAfter);
    return new Response(JSON.stringify({ ...body, request_id: requestId }), { status, headers });
  };
  const refuse = (code, extra = {}, fields = {}, retryAfter = null) => finish(ERROR_STATUS[code], { error: { code, ...extra } }, { code: fields.code || code, ...fields }, retryAfter);
  return { finish, refuse };
}

/**
 * createIngestHandler(deps) → { fetch(request, env) }
 *   registry    frozen record-schema registry (INT-007 schemas; validate.js)
 *   keyring     verifier keyring loaded with signature.js loadKeyring (public keys only),
 *               or (env) => keyring, e.g. loadKeyring(JSON.parse(env.INTEL_COLLECTOR_VERIFY_KEYS))
 *   nonces      INT-018 nonce store; must be shared across instances in production (INT-019)
 *   quarantine  (env, signed) => INT-016 createQuarantine(...) instance for this request. signed is
 *               { query, content_type, headers } of the verified request, for whoever verifies the
 *               stored bytes again, or null when the stored bytes are not the signed ones
 *   admit       optional async ({identity, key_id, bytes, now}) => {ok, reason, retry_after_s?};
 *               INT-006 backpressure and admitRequest. reason "overloaded" → 503,
 *               "store-unavailable" → 503, any other refusal → 429
 *   enqueue     optional async ({env, digest, provenance_id, key_id, header, now}) => {ok, state};
 *               called after the batch is stored, for new and repeated batches alike
 *   audience, path, limits, allow (redaction waivers), now() ms, sink (log line sink)
 */
export function createIngestHandler({ registry, keyring, nonces, quarantine, admit, enqueue, audience = DEFAULT_AUDIENCE, path = DEFAULT_PATH, limits, allow = [], now = () => Date.now(), sink = (l) => console.log(l), skew_s, max_age_s } = {}) {
  if (!registry || typeof registry.get !== "function") throw new TypeError("createIngestHandler needs a schema registry");
  if (typeof quarantine !== "function") throw new TypeError("createIngestHandler needs a quarantine factory");
  const lim = resolveLimits(limits);
  createLogger(sink); // refuses a sink that is not a function now, not at the first request
  const windows = {};
  if (skew_s !== undefined) windows.skew_s = skew_s;
  if (max_age_s !== undefined) windows.max_age_s = max_age_s;

  return {
    async fetch(request, env) {
      const { finish, refuse } = createResponder({ now, sink });

      const e = checkEnvironment(env);
      if (!e.ok) return refuse(e.code, {}, { code: e.reason });

      const url = new URL(request.url);
      if (url.pathname !== path) return refuse("not_found");
      if (request.method !== "POST") return refuse("method_not_allowed");

      // Anonymous callers are turned away before a byte of the body is read.
      if (Object.values(SIG_HEADERS).some((h) => !request.headers.get(h))) return refuse("unauthorized", {}, { code: "missing_header" });

      const ct = (request.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
      if (!CONTENT_TYPES.has(ct)) return refuse("unsupported_media_type");
      const cl = request.headers.get("content-length");
      if (cl === null) return refuse("length_required");
      if (!/^\d{1,10}$/.test(cl)) return refuse("bad_content_length");
      if (Number(cl) > lim.maxBatchBytes) return refuse("batch_too_large", {}, { bytes: Number(cl) });
      let read;
      // A body that breaks off is not the declared one. No nonce is used yet, so the same request may be sent again.
      try { read = await readCapped(request.body, lim.maxBatchBytes); } catch { return refuse("bad_content_length", {}, { code: "body_unreadable" }); }
      if (!read.ok) return refuse("batch_too_large");
      const bytes = read.bytes;

      let kr;
      try { kr = typeof keyring === "function" ? keyring(env) : keyring; } catch { kr = null; }
      if (!kr) return refuse("misconfigured", {}, { code: "keyring" });
      const v = await verifyRequest({
        method: request.method, path: url.pathname, query: url.search, headers: request.headers, body: bytes,
        audience, keyring: kr, nonces, now: Math.floor(now() / 1000), ...windows,
      });
      if (!v.ok) {
        // invalid_config and nonce_store_unavailable are ours, not the caller's.
        if (v.reason === "invalid_config" || v.reason === "nonce_store_unavailable") return refuse("misconfigured", {}, { code: v.reason });
        return refuse("unauthorized", {}, { code: v.reason });
      }
      const who = { identity: v.identity };
      if (!SUBMITTERS.includes(v.identity)) return refuse("forbidden", {}, { ...who, code: "grant_missing" });

      if (admit) {
        let a;
        try { a = await admit({ identity: v.identity, key_id: v.key_id, bytes: bytes.byteLength, now: now() }); } catch { a = { ok: false, reason: "store-unavailable" }; }
        if (!a || a.ok !== true) {
          const wait = a?.retry_after_s ?? null;
          if (a?.reason === "store-unavailable") return refuse("store_unavailable", {}, { ...who, code: "quota_store" }, wait);
          if (a?.reason === "overloaded") return refuse("overloaded", {}, { ...who, code: "backpressure" }, wait);
          return refuse("too_many_requests", {}, { ...who, code: a?.reason === "deferred" ? "backpressure" : "quota" }, wait);
        }
      }

      const val = validateBatch(bytes, { registry, limits: lim });
      if (!val.ok) {
        const { code, line, path: p } = val.error;
        return refuse("invalid_batch", { reason: code, line, path: p, contract: VALIDATION_CONTRACT }, { ...who, code, line, path: p });
      }
      const h = val.header;
      const missing = ["source_run_id", "source_run_attempt", "source_workflow", "source_artifact"].find((k) => h[k] === undefined);
      if (missing) return refuse("missing_provenance", { path: missing }, { ...who, path: missing });

      // The header is stored, logged and copied into provenance, and cannot be
      // redacted without changing what the batch is. An uncertain token is not
      // refused here: artifact and repository names can look like one.
      const inHeader = classifyRecord(h, { allow }).findings.find((f) => f.class === "customer-data" || (f.class === "restricted" && f.detector !== "high_entropy"));
      if (inHeader) {
        const { path: p, detector } = inHeader;
        return refuse(inHeader.class === "customer-data" ? "customer_data" : "credential_in_header", { line: 1, path: p, detector, contract: REDACTION_CONTRACT }, { ...who, line: 1, path: p, detector });
      }

      const classified = [];
      const counts = { accept: 0, accept_redacted: 0, quarantine: 0, refuse: 0 };
      for (let i = 0; i < val.records.length; i++) {
        const c = classifyRecord(val.records[i], { allow });
        counts[c.disposition]++;
        classified.push(c);
        if (c.disposition === "refuse") {
          // The architecture stores customer data nowhere: refuse the batch.
          const f = c.findings.find((x) => x.class === "customer-data");
          return refuse("customer_data", { line: i + 2, path: f.path, detector: f.detector, contract: REDACTION_CONTRACT }, { ...who, line: i + 2, path: f.path, detector: f.detector });
        }
      }

      const clean = redactBatch(bytes, classified, { registry, limits: lim, allow });
      if (!clean.ok) {
        const { line, path: p, detector } = clean;
        return refuse("not_redactable", { reason: detector, line, path: p, contract: REDACTION_CONTRACT }, { ...who, line, path: p });
      }

      const signed = { query: url.search, content_type: request.headers.get("content-type"), headers: Object.fromEntries(Object.values(SIG_HEADERS).map((n) => [n, request.headers.get(n)])) };
      const store = quarantine(env, clean.exact ? signed : null);
      // Redacted bytes are not the signed ones, so the processor could not check who sent them.
      const sender = clean.exact ? v.key_id : UNVERIFIED;
      const put = await store.put({
        identity: { role: v.identity, id: sender },
        bytes: clean.bytes,
        provenance: {
          repository: h.source_repository, commit: h.source_commit, workflow: h.source_workflow,
          run_id: h.source_run_id, run_attempt: h.source_run_attempt, artifact: h.source_artifact,
          collector: sender,
          // The signed digest describes the stored bytes only when they are the
          // signed bytes. After redaction it is left out: a digest of text that
          // held a weak password could be used to guess it.
          ...(clean.exact ? { declared_digest: "sha256:" + request.headers.get(SIG_HEADERS.content_sha256) } : {}),
        },
      });
      if (!put.ok) {
        return put.reason === "store_error" ? refuse("store_unavailable", {}, { ...who, code: put.reason }) : refuse("rejected_by_store", { reason: put.reason }, { ...who, code: put.reason });
      }
      let processing;
      if (enqueue) {
        let q;
        try { q = await enqueue({ env, digest: put.digest, provenance_id: put.provenance_id, key_id: v.key_id, header: h, now: now() }); } catch { q = null; }
        if (!q || q.ok !== true) return refuse("store_unavailable", {}, { ...who, code: "enqueue", batch_id: h.batch_id });
        processing = q.state;
      }
      const summary = { records: val.records.length, accepted: counts.accept, accepted_redacted: counts.accept_redacted, quarantined: counts.quarantine };
      return finish(put.created ? 202 : 200,
        { batch_id: h.batch_id, digest: put.digest, object_key: put.key, duplicate: !put.created, exact: clean.exact, ...summary, ...(processing === undefined ? {} : { processing }) },
        { ...who, batch_id: h.batch_id, object_key: put.key, records: summary.records, quarantined: summary.quarantined, bytes: clean.bytes.byteLength });
    },
  };
}
