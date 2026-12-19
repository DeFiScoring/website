// Immutable evidence store (#196): interface and rules. No binding is
// registered here: `bucket` is anything with the R2 subset used below
// (head, get, put, delete), and `manifest` is the D1 manifest interface.
// The R2 binding, the `evidence_objects` migration and the admin lookup
// route wait for #200 to allocate them; tests use test/lib/fake-r2.mjs and
// test/lib/fake-evidence-manifest.mjs.
//
// Rules:
//   - content-addressed: the key embeds the sha256 of the stored bytes;
//   - create-only: a second write of the same bytes is a no-op ("duplicate");
//     there is no update function (test/evidence-store.mjs asserts the
//     export list);
//   - redaction before write: the request is stored only as its
//     credential-free identity (#194); bytes carrying a credential, and
//     wallet-scoped responses (M1 stores asset-level evidence only), are
//     rejected, never stored;
//   - verify on read: bytes whose hash differs are reported "tampered", not served;
//   - deletion only through expire(), which leaves the manifest row as a
//     tombstone with the rule and reason;
//   - failure rule: publishWithEvidence() turns a failed write into an
//     unavailable observation; nothing is published without evidence.
//
// Contract: docs/data-contracts/evidence-store.md.

import { safeLocator, containsCredential } from "./evidence.js";
import { COMMITTABLE_LICENCE_CLASSES } from "./licence-class.js";

export const EVIDENCE_STORE_VERSION = "1";

export const OBJECT_CLASSES = Object.freeze({
  evidence: { prefix: "evidence/", retention_class: "evidence_raw", holds: "raw upstream responses" },
  artifacts: { prefix: "artifacts/", retention_class: "model_artifact", holds: "model parameters and cards by version (#112)" },
  replay: { prefix: "replay/", retention_class: "replay_frozen", holds: "frozen replay datasets (#199, #118)" },
});

export const OBJECT_STATE = Object.freeze({
  STORED: "stored",
  DUPLICATE: "duplicate",
  REJECTED: "rejected",
  WRITE_FAILED: "write_failed",
  EXPIRED: "expired",
});

export const READ_STATE = Object.freeze({
  OK: "ok",
  TAMPERED: "tampered",
  MISSING: "missing",
  EXPIRED: "expired",
});

export const REFERENCE_AVAILABILITY = Object.freeze({
  AVAILABLE: "available",
  RESTRICTED: "restricted_by_licence",
  EXPIRED: "expired",
});

async function sha256Hex(bytes) {
  const d = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function toBytes(body) {
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (typeof body === "string") return new TextEncoder().encode(body);
  throw new TypeError("evidence body must be bytes or a string");
}

/**
 * Compare the bucket object at `key` with the expected hash. Returns
 * "match", "manifest_object_missing", "manifest_object_mismatch" or
 * "bucket_read_failed". Uses R2's stored SHA-256 checksum when head()
 * returns one (put() records it), else reads and hashes the bytes.
 */
async function verifyBucketObject(bucket, key, hex) {
  try {
    const head = await bucket.head(key);
    if (!head) return "manifest_object_missing";
    const sum = head.checksums && head.checksums.sha256;
    if (sum) {
      const have = [...new Uint8Array(sum)].map((b) => b.toString(16).padStart(2, "0")).join("");
      return have === hex ? "match" : "manifest_object_mismatch";
    }
    const obj = await bucket.get(key);
    if (!obj) return "manifest_object_missing";
    return (await sha256Hex(toBytes(await obj.arrayBuffer()))) === hex ? "match" : "manifest_object_mismatch";
  } catch {
    return "bucket_read_failed";
  }
}

/** Object key for a class and hash: "<prefix>sha256/<2 hex>/<64 hex>". */
export function objectKey(cls, hex) {
  const c = OBJECT_CLASSES[cls];
  if (!c) throw new TypeError(`unknown object class ${cls}`);
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new TypeError("bad sha256 hex");
  return `${c.prefix}sha256/${hex.slice(0, 2)}/${hex}`;
}

/**
 * Store one object. input:
 *   { cls, body, request?: {url, method, body}, response_status?, envelope?,
 *     wallet_scoped?, secrets?: string[] (values known to have been sent) }
 * Returns { state, ref?: "sha256:<hex>", key?, reason? }.
 */
export async function putObject({ bucket, manifest }, input, { now }) {
  const { cls = "evidence", body, request = null, response_status = null, envelope = null, wallet_scoped = false, secrets = [] } = input;
  if (!OBJECT_CLASSES[cls]) return { state: OBJECT_STATE.REJECTED, reason: "unknown_class" };
  if (cls === "evidence" && wallet_scoped) return { state: OBJECT_STATE.REJECTED, reason: "wallet_scoped_not_stored" };
  const bytes = toBytes(body);
  const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  if (containsCredential(text) || secrets.some((s) => s && s.length >= 6 && text.includes(s))) {
    return { state: OBJECT_STATE.REJECTED, reason: "credential_in_body" };
  }
  let identity = null;
  if (request) {
    // #305's credential-free locator. The body is not part of the stored
    // identity: a POST body can carry a wallet address.
    identity = safeLocator(request.method || "GET", request.url);
    if (containsCredential(identity) || secrets.some((s) => s && s.length >= 6 && identity.includes(s))) return { state: OBJECT_STATE.REJECTED, reason: "credential_in_request" };
  }
  if (envelope && containsCredential(JSON.stringify(envelope))) return { state: OBJECT_STATE.REJECTED, reason: "credential_in_envelope" };

  const hex = await sha256Hex(bytes);
  const key = objectKey(cls, hex);
  const ref = "sha256:" + hex;

  const existing = await manifest.get(ref);
  if (existing && existing.state !== OBJECT_STATE.EXPIRED) {
    // #755: a manifest row is a claim about the bucket, not proof. After a
    // D1 restore the row can describe an object that is gone or different.
    // Reuse only bytes that are there and hash to the ref; otherwise
    // withhold with a distinct reason and write nothing: diagnosis must not
    // overwrite conflicting bytes, and reconciliation is a separate step.
    const v = await verifyBucketObject(bucket, existing.key || key, hex);
    if (v === "match") return { state: OBJECT_STATE.DUPLICATE, ref, key };
    return { state: OBJECT_STATE.WRITE_FAILED, ref, key, reason: v };
  }
  if (existing && existing.state === OBJECT_STATE.EXPIRED) return { state: OBJECT_STATE.REJECTED, ref, reason: "expired_hash_not_rewritten" };

  try {
    const head = await bucket.head(key);
    if (!head) await bucket.put(key, bytes, { sha256: hex });
    else {
      // Bytes already at the content key (a write whose manifest insert
      // failed, or something else). Create-only storage cannot replace them,
      // so record a row only if they really are these bytes: otherwise the
      // write would report success for evidence readObject would refuse.
      const obj = await bucket.get(key);
      const have = obj ? await sha256Hex(toBytes(await obj.arrayBuffer())) : null;
      if (have !== hex) return { state: OBJECT_STATE.WRITE_FAILED, ref, reason: "object_mismatch" };
    }
  } catch (e) {
    return { state: OBJECT_STATE.WRITE_FAILED, ref, reason: "bucket_write_failed", error: String(e && e.message || e) };
  }
  const row = {
    ref, key, cls, size: bytes.byteLength, state: OBJECT_STATE.STORED,
    request_identity: identity, response_status,
    evidence_type: envelope?.evidence_type ?? null, sub_kind: envelope?.sub_kind ?? null,
    source_id: envelope?.source_id ?? null, licence_id: envelope?.licence_id ?? null, licence_class: envelope?.licence_class ?? null,
    observed_at: envelope?.observed_at ?? null, ingested_at: now,
    tombstone_reason: null, tombstone_rule: null,
  };
  try {
    const inserted = await manifest.insertIfAbsent(row);
    if (!inserted) return { state: OBJECT_STATE.DUPLICATE, ref, key };
  } catch (e) {
    // Object without manifest row: unreferenced bytes are harmless and the
    // next write of the same bytes completes the row (head() finds the object).
    return { state: OBJECT_STATE.WRITE_FAILED, ref, reason: "manifest_write_failed", error: String(e && e.message || e) };
  }
  return { state: OBJECT_STATE.STORED, ref, key };
}

/** Read and verify. Returns { state, bytes?, row? }. Tampered bytes are never returned. */
export async function readObject({ bucket, manifest }, ref) {
  const row = await manifest.get(ref);
  if (!row) return { state: READ_STATE.MISSING };
  if (row.state === OBJECT_STATE.EXPIRED) return { state: READ_STATE.EXPIRED, row };
  const obj = await bucket.get(row.key);
  if (!obj) return { state: READ_STATE.MISSING, row };
  const bytes = toBytes(await obj.arrayBuffer());
  if ("sha256:" + (await sha256Hex(bytes)) !== ref) return { state: READ_STATE.TAMPERED, row };
  return { state: READ_STATE.OK, bytes, row };
}

/**
 * The public evidence reference shown beside a figure: hash, source and
 * times, never the bytes. Licensed raw data whose class is not openly
 * redistributable is "restricted_by_licence" (#195 replaces the class rule).
 */
export async function publicReference({ manifest }, ref) {
  const row = await manifest.get(ref);
  if (!row) return null;
  const availability = row.state === OBJECT_STATE.EXPIRED ? REFERENCE_AVAILABILITY.EXPIRED
    : COMMITTABLE_LICENCE_CLASSES.includes(row.licence_class) ? REFERENCE_AVAILABILITY.AVAILABLE
    : REFERENCE_AVAILABILITY.RESTRICTED;
  return {
    ref: row.ref, source_id: row.source_id, evidence_type: row.evidence_type,
    observed_at: row.observed_at, ingested_at: row.ingested_at, availability,
  };
}

/**
 * Lifecycle deletion: keeps the manifest row as a tombstone, then removes
 * the bytes. The tombstone is written first, so a failure never leaves a
 * "stored" row whose bytes are gone. If the byte delete fails, the row is
 * already expired and calling expire() again finishes the delete.
 * Adapter errors become stable reasons; this module owns every outcome code.
 * Returns { ok, reason?, bytes_deleted? }.
 */
export async function expire({ bucket, manifest }, ref, { rule, reason, now }) {
  if (!rule || !reason) throw new TypeError("expire: rule and reason required");
  const row = await manifest.get(ref);
  if (!row) return { ok: false, reason: "missing" };
  if (row.state === OBJECT_STATE.EXPIRED) {
    // Finish a delete that failed after the tombstone was written.
    let lingering;
    try { lingering = await bucket.head(row.key); } catch { return { ok: false, reason: "bucket_unavailable" }; }
    if (!lingering) return { ok: false, reason: "already_expired" };
    try { await bucket.delete(row.key); } catch { return { ok: false, reason: "bucket_delete_failed" }; }
    return { ok: true, reason: "pending_delete_completed", bytes_deleted: true };
  }
  try {
    await manifest.tombstone(ref, { rule, reason, at: now });
  } catch {
    return { ok: false, reason: "manifest_tombstone_failed", bytes_deleted: false };
  }
  try {
    await bucket.delete(row.key);
  } catch {
    return { ok: true, reason: "bucket_delete_failed", bytes_deleted: false };
  }
  return { ok: true, bytes_deleted: true };
}

/**
 * Failure rule: store the raw bytes first; only an observation whose
 * evidence is stored (or already present) is published with raw_ref. Any
 * other outcome publishes it as unavailable, value null, with the reason.
 */
export async function publishWithEvidence(store, envelope, input, { now }) {
  const r = await putObject(store, { ...input, envelope }, { now });
  if (r.state === OBJECT_STATE.STORED || r.state === OBJECT_STATE.DUPLICATE) {
    return { envelope: { ...envelope, raw_ref: r.ref }, evidence: r };
  }
  return {
    envelope: { ...envelope, raw_ref: null, status: "unavailable", value: null, reason: `evidence_${r.state}${r.reason ? ":" + r.reason : ""}` },
    evidence: r,
  };
}
