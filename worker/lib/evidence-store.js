// worker/lib/evidence-store.js — immutable raw evidence, artifact and replay store (#196).
//
// Bytes go to R2 (binding EVIDENCE_BUCKET) under a content-addressed key,
// and one manifest row goes to D1 (evidence_objects, migration 0032).
//   - Create-only. The put is conditional (onlyIf etagDoesNotMatch "*"), and
//     a second write of the same bytes is a no-op that reports "duplicate".
//     There is no update function in this module.
//   - Redacted before write. The request identity is safeLocator() from
//     #194. Known secret values and credential-shaped parameters are
//     replaced in the body before hashing. If anything credential-shaped
//     remains, the write is "rejected".
//   - Wallet-scoped responses are not stored in M1: rejected.
//   - The hash is checked on read. A tampered object is reported as
//     "tampered" and its bytes are not returned.
//   - Failure rule: storeObservationEvidence() returns status "unavailable"
//     for the observation whenever its evidence was not stored. The caller
//     must not publish a value without evidence.
//   - Lifecycle: expireEvidence() deletes the bytes and keeps the manifest
//     row as an expired tombstone with its reason.
// Without the bucket binding (M0: no R2 is bound, #193), every write is
// "write_failed", so nothing is published without evidence.
import { safeLocator, containsCredential } from "./evidence.js";

export const CLASSES = Object.freeze({ evidence: "evidence/", artifacts: "artifacts/", replay: "replay/" });
export const OBJECT_STATES = ["stored", "duplicate", "rejected", "write_failed", "expired"];
const SECRET_PARAM = /([?&;][\w-]*?(?:api[-_]?key|apikey|key|access[-_]?token|token|secret|password|passwd|auth|signature|sig)=)[^&\s"'\\]*/gi;
const enc = new TextEncoder();

async function sha256Hex(bytes) {
  const d = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
const toBytes = (b) => (typeof b === "string" ? enc.encode(b) : b instanceof Uint8Array ? b : new Uint8Array(b));
export const objectKey = (cls, hex) => `${CLASSES[cls]}${hex.slice(0, 2)}/${hex}`;

/** Redact a response body: known secret values and credential-shaped parameters. */
export function redactBody(text, secrets = []) {
  let out = String(text);
  for (const s of secrets) if (s && s.length >= 6) out = out.split(s).join("<redacted>");
  return out.replace(SECRET_PARAM, "$1<redacted>");
}

/**
 * Store one object. Returns { status, sha256?, key?, reason? } with status
 * one of stored, duplicate, rejected, write_failed.
 */
export async function putEvidence(env, { cls = "evidence", body, request = null, walletScoped = false, secrets = [], envelope = {}, now = Date.now() }) {
  if (!CLASSES[cls]) return { status: "rejected", reason: "unknown_class" };
  if (walletScoped) return { status: "rejected", reason: "wallet_scoped_not_stored_in_m1" };
  let bytes = toBytes(body ?? "");
  let locator = null;
  if (request && request.url) {
    try { locator = safeLocator(request.method || "GET", request.url); } catch { return { status: "rejected", reason: "bad_request_url" }; }
    for (const s of secrets) if (s && locator.includes(s)) return { status: "rejected", reason: "secret_in_locator" };
  }
  if (cls === "evidence") {
    const text = new TextDecoder().decode(bytes);
    const red = redactBody(text, secrets);
    if (containsCredential(red.replace(/[?&;][\w-]*=<redacted>/g, ""))) return { status: "rejected", reason: "credential_after_redaction" };
    bytes = enc.encode(red);
  }
  const hex = await sha256Hex(bytes);
  const key = objectKey(cls, hex);
  const bucket = env.EVIDENCE_BUCKET;
  if (!bucket) return { status: "write_failed", reason: "no_bucket_binding", sha256: hex };
  let put;
  try {
    put = await bucket.put(key, bytes, { onlyIf: { etagDoesNotMatch: "*" }, customMetadata: { sha256: hex, class: cls } });
  } catch (e) {
    return { status: "write_failed", reason: "bucket_put_failed", sha256: hex };
  }
  // null: R2 refused because the key exists. The same key means the same
  // bytes, unless the stored object was tampered with; that is caught on read.
  const duplicate = put === null;
  try {
    await env.HEALTH_DB.prepare(
      `INSERT OR IGNORE INTO evidence_objects
         (sha256, object_key, class, size, evidence_type, sub_kind, source_id, licence_id, request_locator, param_hash,
          response_status, observed_at, ingested_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      hex, key, cls, bytes.byteLength, envelope.evidence_type ?? null, envelope.sub_kind ?? null, envelope.source_id ?? null,
      envelope.licence_id || "unregistered", locator, locator ? await sha256Hex(enc.encode(locator)) : null,
      request?.status ?? null, envelope.observed_at ?? null, now,
    ).run();
  } catch (e) {
    return { status: "write_failed", reason: "manifest_write_failed", sha256: hex, key };
  }
  return { status: duplicate ? "duplicate" : "stored", sha256: hex, key };
}

/**
 * Store an observation's evidence. On success the observation keeps its
 * status and gains raw_ref. On any failure its status becomes
 * "unavailable" and its value is dropped: never published without evidence.
 */
export async function storeObservationEvidence(env, observation, evidenceArgs) {
  const r = await putEvidence(env, evidenceArgs);
  if (r.status === "stored" || r.status === "duplicate") return { observation: { ...observation, raw_ref: r.key }, evidence: r };
  return { observation: { ...observation, value: null, raw_ref: null, status: "unavailable", reason: `evidence_${r.status}` }, evidence: r };
}

/** Internal reader: verifies the hash. Returns { status: ok | tampered | expired | missing, bytes? }. */
export async function getEvidence(env, hex) {
  const row = await env.HEALTH_DB.prepare("SELECT object_key, status, expired_reason FROM evidence_objects WHERE sha256 = ?").bind(hex).first();
  if (!row) return { status: "missing" };
  if (row.status === "expired") return { status: "expired", reason: row.expired_reason };
  if (!env.EVIDENCE_BUCKET) return { status: "missing", reason: "no_bucket_binding" };
  const obj = await env.EVIDENCE_BUCKET.get(row.object_key);
  if (!obj) return { status: "missing", reason: "object_absent" };
  const bytes = new Uint8Array(await obj.arrayBuffer());
  if ((await sha256Hex(bytes)) !== hex) {
    console.error(`[evidence-store] hash mismatch for ${row.object_key}`);
    return { status: "tampered" };
  }
  return { status: "ok", bytes };
}

/**
 * Public evidence reference: hash, source and times, never the bytes.
 * state: available, restricted (the licence forbids showing raw bytes), or expired.
 */
export async function evidenceReference(env, hex, { rawAllowed = false } = {}) {
  const row = await env.HEALTH_DB.prepare(
    "SELECT sha256, source_id, licence_id, evidence_type, observed_at, ingested_at, status, expired_reason FROM evidence_objects WHERE sha256 = ?",
  ).bind(hex).first();
  if (!row) return null;
  const state = row.status === "expired" ? "expired" : rawAllowed ? "available" : "restricted";
  return { sha256: row.sha256, source_id: row.source_id, licence_id: row.licence_id, evidence_type: row.evidence_type, observed_at: row.observed_at, ingested_at: row.ingested_at, state, ...(state === "expired" ? { reason: row.expired_reason } : {}) };
}

/** Lifecycle deletion: bytes removed, manifest row kept as a tombstone. Requires a reason. */
export async function expireEvidence(env, hex, reason, { now = Date.now() } = {}) {
  if (!reason) throw new Error("expireEvidence: a reason is required");
  const row = await env.HEALTH_DB.prepare("SELECT object_key, status FROM evidence_objects WHERE sha256 = ?").bind(hex).first();
  if (!row || row.status === "expired") return { changed: false };
  if (env.EVIDENCE_BUCKET) await env.EVIDENCE_BUCKET.delete(row.object_key);
  const r = await env.HEALTH_DB.prepare(
    "UPDATE evidence_objects SET status = 'expired', expired_at = ?, expired_reason = ? WHERE sha256 = ? AND status = 'stored'",
  ).bind(now, String(reason).slice(0, 200), hex).run();
  return { changed: r.meta.changes === 1 };
}
