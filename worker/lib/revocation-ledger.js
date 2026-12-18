// Revocation ledger outside D1 (#531, #751). Owner decision 2026-12-16:
// production keeps the record of revocations made after a restore point in
// R2, append-only, so a D1 restore cannot roll it back. After a restore the
// entries newer than the restore point are read back and re-applied to D1.
//
// No binding is registered here: `bucket` is anything with the R2 subset
// used below (head, get, put, list). The bucket is provisioned by the owner;
// there is no wrangler change. Tests use the replay R2Bucket fake
// (test/lib/replay.mjs), which honours the create-only condition.
//
// Rules (mirroring worker/lib/evidence-store.js):
//   - content-addressed: the key is
//       revocations/<15-digit revoked_at ms>-<sha256 of canonical JSON>.json
//     so keys sort by revocation time and name their bytes;
//   - create-only: an existing key is never overwritten (head check, then a
//     put with onlyIf etagDoesNotMatch "*"); there is no update or delete
//     function here;
//   - no secrets and no personal data: an entry carries exactly kind, id,
//     user_id, revoked_at, reason_code and actor_role. Session ids and
//     identity subjects are stored only as "sha256:<hex>" digests
//     (revocationId()); anything that looks like an email, a credential or
//     a raw API key is refused, never stored;
//   - a failed write is returned as write_failed, never dropped silently;
//   - verify on read: every object is re-hashed against its key; a missing,
//     unreadable, altered or invalid object is reported as a problem and is
//     not returned as an entry.
//
// Contract: docs/architecture/recovery.md ("Revocation ledger in R2").

import { containsCredential } from "./evidence.js";

export const REVOCATION_LEDGER_VERSION = "1";
export const REVOCATION_PREFIX = "revocations/";
export const REVOCATION_KINDS = Object.freeze(["session", "api_key", "wallet_link", "identity_link"]);
export const ENTRY_FIELDS = Object.freeze(["kind", "id", "user_id", "revoked_at", "reason_code", "actor_role"]);
// Kinds whose natural id is a bearer value or a personal identifier: only a
// digest is stored.
export const DIGEST_KINDS = Object.freeze(["session", "identity_link"]);

export const APPEND_STATE = Object.freeze({
  STORED: "stored",
  EXISTS: "exists",
  REJECTED: "rejected",
  WRITE_FAILED: "write_failed",
});

const KEY_RE = /^revocations\/(\d{15})-([0-9a-f]{64})\.json$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const EMAIL_RE = /[^\s@]+@[^\s@]+/;
const RAW_KEY_RE = /\bdfs_[a-z]+_[0-9a-f]{8,}/i; // worker/lib/api-keys.js key shape
const MAX_FUTURE_MS = 5 * 60 * 1000;

async function sha256Hex(bytes) {
  const d = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
const utf8 = (s) => new TextEncoder().encode(s);

/** Canonical JSON of an entry: the six fields, in ENTRY_FIELDS order. */
export function canonicalEntry(entry) {
  return JSON.stringify(Object.fromEntries(ENTRY_FIELDS.map((f) => [f, entry[f]])));
}

/**
 * The id to record for a kind. Sessions and identity links are recorded
 * only as a digest of their raw id ("provider:subject" for an identity), so
 * the ledger never holds a session id or an identity subject.
 */
export async function revocationId(kind, raw) {
  if (!REVOCATION_KINDS.includes(kind)) throw new TypeError(`unknown revocation kind ${kind}`);
  if (typeof raw !== "string" || !raw) throw new TypeError("revocationId: raw id required");
  return DIGEST_KINDS.includes(kind) ? "sha256:" + (await sha256Hex(utf8(raw))) : raw;
}

/** Object key for an entry: "revocations/<15-digit ms>-<sha256>.json". */
export function revocationKey(revokedAtMs, hex) {
  if (!Number.isSafeInteger(revokedAtMs) || revokedAtMs < 0) throw new TypeError("bad revocation time");
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new TypeError("bad sha256 hex");
  return `${REVOCATION_PREFIX}${String(revokedAtMs).padStart(15, "0")}-${hex}.json`;
}

/**
 * Validate one entry. Returns { ok, reasons: string[] }. Reasons are stable
 * codes and name fields, never values.
 */
export function validateEntry(entry, { now } = {}) {
  const r = [];
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return { ok: false, reasons: ["not_an_object"] };
  for (const k of Object.keys(entry)) if (!ENTRY_FIELDS.includes(k)) r.push(`field_not_allowed:${k}`);
  for (const f of ENTRY_FIELDS) if (typeof entry[f] !== "string" || !entry[f]) r.push(`field_missing:${f}`);
  if (r.length) return { ok: false, reasons: r };
  const text = JSON.stringify(entry);
  if (EMAIL_RE.test(text)) r.push("email_refused");
  if (containsCredential(text) || RAW_KEY_RE.test(text)) r.push("credential_refused");
  if (!REVOCATION_KINDS.includes(entry.kind)) r.push("kind_unknown");
  if (DIGEST_KINDS.includes(entry.kind) && !DIGEST_RE.test(entry.id)) r.push("id_not_digest");
  if (!/^[A-Za-z0-9._:/-]{1,200}$/.test(entry.id)) r.push("id_invalid");
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(entry.user_id)) r.push("user_id_invalid");
  if (!ISO_RE.test(entry.revoked_at) || !Number.isFinite(Date.parse(entry.revoked_at))) r.push("revoked_at_invalid");
  else if (Number.isFinite(now) && Date.parse(entry.revoked_at) > now + MAX_FUTURE_MS) r.push("revoked_at_in_future");
  if (!/^[a-z][a-z0-9_]{0,63}$/.test(entry.reason_code)) r.push("reason_code_invalid");
  if (!/^[a-z][a-z_]{0,31}$/.test(entry.actor_role)) r.push("actor_role_invalid");
  return { ok: r.length === 0, reasons: r };
}

/**
 * Append one revocation. Create-only and content-addressed.
 * Returns { state, key?, reasons?, reason?, same_content? }:
 *   stored        the object was written;
 *   exists        the key is already there (never overwritten); same_content
 *                 says whether the stored bytes are this entry, so a retry
 *                 after an unknown write outcome can tell it was recorded;
 *   rejected      the entry is invalid or carries secrets or personal data;
 *   write_failed  the bucket refused or failed; the caller must surface it.
 */
export async function appendRevocation(bucket, entry, { now } = {}) {
  const v = validateEntry(entry, { now });
  if (!v.ok) return { state: APPEND_STATE.REJECTED, reasons: v.reasons };
  const body = canonicalEntry(entry);
  const bytes = utf8(body);
  const hex = await sha256Hex(bytes);
  const key = revocationKey(Date.parse(entry.revoked_at), hex);
  const existing = async () => {
    const obj = await bucket.get(key);
    const have = obj ? await sha256Hex(new Uint8Array(await obj.arrayBuffer())) : null;
    return { state: APPEND_STATE.EXISTS, key, same_content: have === hex };
  };
  try {
    if (await bucket.head(key)) return await existing();
    const res = await bucket.put(key, bytes, {
      onlyIf: { etagDoesNotMatch: "*" },
      customMetadata: { sha256: hex, ledger_version: REVOCATION_LEDGER_VERSION },
      httpMetadata: { contentType: "application/json" },
    });
    // R2 returns null when the create-only condition fails: a concurrent
    // writer created the key between head and put.
    if (res === null) return await existing();
  } catch (e) {
    return { state: APPEND_STATE.WRITE_FAILED, key, reason: "bucket_write_failed", error: String((e && e.message) || e) };
  }
  return { state: APPEND_STATE.STORED, key };
}

/**
 * Read every entry revoked at or after restorePointMs, verified, in key
 * order (revocation time, then hash). Returns { ok, entries, problems }.
 * problems: [{ key?, reason }] with reasons list_failed, key_malformed,
 * object_missing, read_failed, hash_mismatch, unparseable, entry_invalid,
 * key_time_mismatch. A problem object is never returned as an entry.
 */
export async function listRevocationsSince(bucket, restorePointMs) {
  if (!Number.isFinite(restorePointMs)) throw new TypeError("listRevocationsSince: restore point (ms) required");
  const keys = [];
  const problems = [];
  try {
    let cursor;
    do {
      const page = await bucket.list({ prefix: REVOCATION_PREFIX, cursor });
      for (const o of page.objects || []) keys.push(o.key);
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
  } catch {
    return { ok: false, entries: [], problems: [{ reason: "list_failed" }] };
  }
  keys.sort();
  const entries = [];
  for (const key of keys) {
    const m = KEY_RE.exec(key);
    if (!m) { problems.push({ key, reason: "key_malformed" }); continue; }
    const at = Number(m[1]);
    if (at < restorePointMs) continue;
    let bytes;
    try {
      const obj = await bucket.get(key);
      if (!obj) { problems.push({ key, reason: "object_missing" }); continue; }
      bytes = new Uint8Array(await obj.arrayBuffer());
    } catch {
      problems.push({ key, reason: "read_failed" });
      continue;
    }
    if ((await sha256Hex(bytes)) !== m[2]) { problems.push({ key, reason: "hash_mismatch" }); continue; }
    let entry;
    try { entry = JSON.parse(new TextDecoder().decode(bytes)); } catch { problems.push({ key, reason: "unparseable" }); continue; }
    if (!validateEntry(entry).ok) { problems.push({ key, reason: "entry_invalid" }); continue; }
    if (Date.parse(entry.revoked_at) !== at) { problems.push({ key, reason: "key_time_mismatch" }); continue; }
    entries.push(entry);
  }
  return { ok: problems.length === 0, entries, problems };
}

/**
 * Where each kind lives in D1. `key` columns joined by ":" form the raw id
 * (hashed for DIGEST_KINDS). mode "delete" removes the row; mode "mark" sets
 * `column` where it is still NULL, as ISO text ("iso") or unix ms ("ms").
 * Production: migrations 0006, 0013, 0015.
 */
export const PRODUCTION_TABLES = Object.freeze({
  session: { table: "sessions", user: "user_id", key: ["id"], mode: "delete" },
  api_key: { table: "api_keys", user: "user_id", key: ["id"], mode: "mark", column: "revoked_at", time: "ms" },
  wallet_link: { table: "wallet_connections", user: "user_id", key: ["wallet_address"], mode: "delete", nocase: true },
  identity_link: { table: "account_identities", user: "user_id", key: ["provider", "subject"], mode: "delete" },
});

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
function checkMap(map) {
  for (const k of REVOCATION_KINDS) {
    const t = map[k];
    if (!t) throw new TypeError(`reapplyAfterRestore: no table for ${k}`);
    // Only credential and link tables: never an observations table (#197).
    if (/observations/i.test(t.table)) throw new TypeError(`reapplyAfterRestore: ${k} may not target ${t.table}`);
    for (const n of [t.table, t.user, ...t.key, ...(t.mode === "mark" ? [t.column] : [])]) {
      if (!IDENT.test(n)) throw new TypeError(`reapplyAfterRestore: bad identifier for ${k}`);
    }
  }
}

/**
 * Re-revoke in D1 (the D1 binding API: prepare().bind().all()/run()).
 * Idempotent: a row already revoked or already gone is counted, not
 * touched. Returns { revoked, already_revoked, absent, by_kind }.
 */
export async function reapplyAfterRestore(db, entries, { tables = PRODUCTION_TABLES } = {}) {
  checkMap(tables);
  const zero = () => ({ revoked: 0, already_revoked: 0, absent: 0 });
  const out = { ...zero(), by_kind: Object.fromEntries(REVOCATION_KINDS.map((k) => [k, zero()])) };
  const bump = (kind, field) => { out[field]++; out.by_kind[kind][field]++; };
  for (const e of entries) {
    if (!validateEntry(e).ok) throw new TypeError("reapplyAfterRestore: invalid entry (verify with listRevocationsSince first)");
    const t = tables[e.kind];
    const cols = [...t.key, ...(t.mode === "mark" ? [t.column] : [])];
    const { results = [] } = await db.prepare(`SELECT ${cols.join(", ")} FROM ${t.table} WHERE ${t.user} = ?`).bind(e.user_id).all();
    const want = t.nocase ? e.id.toLowerCase() : e.id;
    let row = null;
    for (const r of results) {
      const raw = t.key.map((c) => String(r[c])).join(":");
      const id = DIGEST_KINDS.includes(e.kind) ? await revocationId(e.kind, raw) : raw;
      if ((t.nocase ? id.toLowerCase() : id) === want) { row = r; break; }
    }
    if (!row) { bump(e.kind, "absent"); continue; }
    if (t.mode === "mark" && row[t.column] !== null && row[t.column] !== undefined) { bump(e.kind, "already_revoked"); continue; }
    const where = `${t.user} = ? AND ${t.key.map((c) => `${c} = ?`).join(" AND ")}`;
    const args = [e.user_id, ...t.key.map((c) => row[c])];
    const res = t.mode === "delete"
      ? await db.prepare(`DELETE FROM ${t.table} WHERE ${where}`).bind(...args).run()
      : await db.prepare(`UPDATE ${t.table} SET ${t.column} = ? WHERE ${where} AND ${t.column} IS NULL`)
        .bind(t.time === "ms" ? Date.parse(e.revoked_at) : e.revoked_at, ...args).run();
    bump(e.kind, Number(res?.meta?.changes || 0) > 0 ? "revoked" : "already_revoked");
  }
  return out;
}
