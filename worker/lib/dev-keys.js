// worker/lib/dev-keys.js — tenant-bound scoped developer keys (#798).
// ----------------------------------------------------------------------------
// Pure lifecycle over an injected store (a Map in tests; D1 later). The raw
// key exists once, in the value returned by `confirmKey`; only its SHA-256
// is kept. Sandbox and production keys have different prefixes and a
// production key cannot be issued without an approval reference.
//
//   draftKey → confirmKey (raw shown once) | cancelDraft (nothing issued)
//   rotateKey → new key, old key valid only for a bounded overlap; an expired
//     key cannot be renewed this way
//   All keys of a customer draw on one daily allowance (customerQuotaId, #798).
//   revokeKey → refused from the next request on
//   (rotate and revoke need a key admin of the key's own tenant; anyone
//    else gets not_found, exactly like a nonexistent key: S12 criterion 23)
//   snapshotKeys / restoreKeys → a restore re-applies the revocation journal,
//     so a key revoked or rotated after the backup does not come back
//   authenticate → { tenant, key_id, env, scopes, books } or a refusal code
//   chargeKey → counted or refused; a lost counter refuses, never estimates
//
// Server-side secrets (the HMAC pepper) come from a Cloudflare secret binding
// passed in by the caller; this module never reads env itself.
// ----------------------------------------------------------------------------

import { sha256 } from '@noble/hashes/sha2.js';
import { hmac } from '@noble/hashes/hmac.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { SCOPES, customerQuotaId } from './ratings-v2.js';

export const PREFIX = Object.freeze({ sandbox: 'dfs_sbx_', production: 'dfs_prd_' });
export const SECRET_HEX = 40;
export const MAX_TTL_MS = 365 * 24 * 3600_000;
export const MAX_OVERLAP_MS = 7 * 24 * 3600_000;
export const DRAFT_TTL_MS = 10 * 60_000;
const KEY_RE = /^dfs_(sbx|prd)_[0-9a-f]{40}$/;

const fail = (code, extra = {}) => ({ ok: false, code, ...extra });

function digest(raw, pepper) {
  if (!pepper) throw new TypeError('key pepper (secret binding) is required');
  return bytesToHex(hmac(sha256, utf8ToBytes(pepper), utf8ToBytes(raw)));
}

/** Metadata safe to show anywhere: no secret, no hash. */
export function redact(rec) {
  return {
    key_id: rec.key_id, quota_id: customerQuotaId(rec), label: rec.label, env: rec.env, prefix: rec.prefix, tenant: rec.tenant,
    scopes: [...rec.scopes], books: [...rec.books], created_at: rec.created_at, expires_at: rec.expires_at,
    revoked_at: rec.revoked_at ?? null, rotated_to: rec.rotated_to ?? null, last_used_day: rec.last_used_day ?? null,
  };
}

function validateRequest(req, now) {
  if (!req.tenant) return fail('tenant_required');
  if (!['sandbox', 'production'].includes(req.env)) return fail('invalid_env');
  if (req.env === 'production' && !req.approval_ref) return fail('production_needs_approval');
  if (!Array.isArray(req.scopes) || !req.scopes.length || !req.scopes.every((s) => SCOPES.includes(s))) return fail('invalid_scope');
  if (!Array.isArray(req.books)) return fail('invalid_books');
  for (const b of req.books) if (!req.tenantBooks || !req.tenantBooks.includes(b)) return fail('book_not_in_tenant', { book: b });
  if (!Number.isFinite(req.expires_at) || req.expires_at <= now || req.expires_at - now > MAX_TTL_MS) return fail('invalid_expiry');
  if (typeof req.label !== 'string' || req.label.length > 60) return fail('invalid_label');
  return { ok: true };
}

/**
 * Step 1: validate and stage a key. Nothing can authenticate yet, and the
 * draft expires by itself, so closing the dialog leaves no live key.
 */
export function draftKey(store, req, { now, random }) {
  const v = validateRequest(req, now);
  if (!v.ok) return v;
  const draft_id = 'kdr_' + random(8);
  store.drafts.set(draft_id, { ...req, scopes: [...req.scopes], books: [...req.books], tenantBooks: undefined,
    draft_id, created_at: now, draft_expires_at: now + DRAFT_TTL_MS });
  return { ok: true, draft_id, preview: { env: req.env, scopes: [...req.scopes], books: [...req.books], expires_at: req.expires_at } };
}

export function cancelDraft(store, draft_id, { actor } = {}) {
  const draft = store.drafts.get(draft_id);
  if (!draft || draft.created_by !== actor) return { ok: true, cancelled: false };
  return { ok: true, cancelled: store.drafts.delete(draft_id) };
}

/** Step 2: issue. The returned `raw` is the only copy anywhere. */
export function confirmKey(store, draft_id, { now, random, pepper, actor }) {
  const d = store.drafts.get(draft_id);
  if (!d) return fail('no_draft');
  if (actor !== d.created_by) return fail('not_draft_owner');
  store.drafts.delete(draft_id);
  if (now >= Math.min(d.draft_expires_at, d.expires_at)) return fail('draft_expired');
  const raw = PREFIX[d.env] + random(SECRET_HEX / 2);
  if (!KEY_RE.test(raw)) throw new Error('random() must return hex');
  const key_id = 'key_' + random(8);
  const rec = {
    key_id, label: d.label, env: d.env, tenant: d.tenant, prefix: raw.slice(0, PREFIX[d.env].length + 4),
    hash: digest(raw, pepper), scopes: [...d.scopes], books: [...d.books], created_by: d.created_by,
    approval_ref: d.approval_ref ?? null, created_at: now, expires_at: d.expires_at, revoked_at: null, rotated_to: null,
  };
  store.keys.set(key_id, rec);
  store.byHash.set(rec.hash, key_id);
  audit(store, { at: now, actor, action: 'key.create', key_id, env: rec.env });
  return { ok: true, raw, display_once: true, key: redact(rec) };
}

/**
 * Rotate and revoke act on a key by id, so they must check who asks.
 * isKeyAdmin(tenant, actor) is supplied by the caller (tenant membership and
 * role); a missing or throwing callback refuses: there is no default that
 * lets anyone through.
 */
function canManage(k, actor, isKeyAdmin) {
  if (!actor || typeof isKeyAdmin !== 'function') return false;
  try { return isKeyAdmin(k.tenant, actor) === true; } catch { return false; }
}

/** New key with the same grants and expiry; the old one keeps working for `overlap_ms` only. */
export function rotateKey(store, key_id, { now, random, pepper, actor, overlap_ms, isKeyAdmin }) {
  const old = store.keys.get(key_id);
  // Another tenant's key answers exactly like a nonexistent one.
  if (!old || old.revoked_at != null || !canManage(old, actor, isKeyAdmin)) return fail('not_found');
  if (old.rotated_to) return fail('already_rotated');
  // Rotation carries the approval over, so it cannot extend it past its expiry.
  if (now >= old.expires_at) return fail('expired');
  if (!Number.isInteger(overlap_ms) || overlap_ms < 0 || overlap_ms > MAX_OVERLAP_MS) return fail('invalid_overlap');
  const d = draftKey(store, { tenant: old.tenant, env: old.env, scopes: old.scopes, books: old.books, tenantBooks: old.books,
    expires_at: old.expires_at, label: old.label, created_by: actor, approval_ref: old.approval_ref }, { now, random });
  if (!d.ok) return d;
  const c = confirmKey(store, d.draft_id, { now, random, pepper, actor });
  if (!c.ok) return c;
  old.rotated_to = c.key.key_id;
  old.expires_at = Math.min(old.expires_at, now + overlap_ms);
  store.revocations.push({ key_id, expires_at: old.expires_at, rotated_to: old.rotated_to });
  audit(store, { at: now, actor, action: 'key.rotate', key_id, to: c.key.key_id, overlap_ms });
  return c;
}

export function revokeKey(store, key_id, { now, actor, isKeyAdmin }) {
  const k = store.keys.get(key_id);
  // Another tenant's key answers exactly like a nonexistent one.
  if (!k || !canManage(k, actor, isKeyAdmin)) return fail('not_found');
  if (k.revoked_at == null) { k.revoked_at = now; store.revocations.push({ key_id, revoked_at: now }); }
  audit(store, { at: now, actor, action: 'key.revoke', key_id });
  return { ok: true, key: redact(k) };
}

/** The stored hash of a presented key, to look it up; null when it cannot be one of ours. */
export const keyDigest = (raw, pepper) => (typeof raw === 'string' && KEY_RE.test(raw) ? digest(raw, pepper) : null);

/** Bearer value → authority, or a refusal. Checks every request. */
export function authenticate(store, raw, { now, pepper, isActiveMember }) {
  if (typeof raw !== 'string' || !KEY_RE.test(raw)) return fail('unauthenticated');
  const key_id = store.byHash.get(digest(raw, pepper));
  const k = key_id && store.keys.get(key_id);
  if (!k) return fail('unauthenticated');
  if (k.revoked_at != null && now >= k.revoked_at) return fail('revoked');
  if (now >= k.expires_at) return fail('expired');
  // Permission loss: a key dies with its creator's membership in the tenant.
  if (isActiveMember(k.tenant, k.created_by) !== true) return fail('permission_lost');
  return { ok: true, auth: { tenant: k.tenant, key_id: k.key_id, env: k.env, scopes: [...k.scopes], books: [...k.books] } };
}

/**
 * Quota counter adapter for ratings-v2. `counter` is a Durable Object stub
 * or a fixture with `increment(key, day) → number`. If it throws, the request
 * is refused and no usage is recorded or estimated.
 */
export function quotaFor(counter, { limitPerDay }) {
  // A missing limit would compare as "never reached".
  if (!Number.isSafeInteger(limitPerDay) || limitPerDay < 0) throw new TypeError('quotaFor needs a whole daily limit');
  return {
    consume({ quota_id, now }) {
      // Counting under no name would give every such caller one shared, unlimited-looking count.
      if (typeof quota_id !== 'string' || !quota_id) throw new TypeError('quotaFor needs a quota_id');
      const day = new Date(now).toISOString().slice(0, 10);
      const n = counter.increment(quota_id, day);         // throws when unavailable
      if (!Number.isInteger(n)) throw new Error('counter returned no count');
      if (n > limitPerDay) {
        const reset = Date.parse(day + 'T00:00:00Z') + 86_400_000;
        return { ok: false, retry_after_s: Math.ceil((reset - now) / 1000) };
      }
      return { ok: true, remaining: limitPerDay - n };
    },
  };
}

/** Usage chart rows for one quota_id (all keys and connections of a customer). A missing day is null (unknown), never 0. */
export function usageSeries(counter, quota_id, days) {
  return days.map((day) => {
    let n = null, reason = null;
    try { n = counter.read(quota_id, day); } catch { reason = 'counter_unavailable'; }
    if (n == null && !reason) reason = 'not_recorded';
    return { day, requests: n, reason };
  });
}

function audit(store, e) { store.audit.push(e); }

export function emptyKeyStore() {
  return { drafts: new Map(), keys: new Map(), byHash: new Map(), audit: [], revocations: [] };
}

/** Backup of keys (hashes, never a raw key). Drafts expire in minutes and are not kept; the journal is kept apart. */
export function snapshotKeys(store) {
  return JSON.parse(JSON.stringify({ keys: [...store.keys.values()] }));
}

/** Restore a backup and re-apply every later revocation and rotation. Refused without the journal, as for grants. */
export function restoreKeys(snapshot, { revocations } = {}) {
  if (!Array.isArray(revocations)) return fail('revocations_unavailable');
  const store = emptyKeyStore();
  for (const k of snapshot.keys) {
    store.keys.set(k.key_id, { ...k, scopes: [...k.scopes], books: [...k.books] });
    store.byHash.set(k.hash, k.key_id);
  }
  for (const r of revocations) {
    const k = store.keys.get(r.key_id);
    if (!k) continue;
    if (r.revoked_at != null) k.revoked_at = Math.min(k.revoked_at ?? Infinity, r.revoked_at);
    if (r.expires_at != null) { k.expires_at = Math.min(k.expires_at, r.expires_at); k.rotated_to = r.rotated_to; }
  }
  store.revocations = revocations.map((r) => ({ ...r }));
  return { ok: true, store };
}

// Credential scanner for examples, diagnostics, logs and browser history.
// Matches our key shapes and common provider tokens. A placeholder such as
// dfs_sbx_<your key> or dfs_sbx_xxxxxxxx… does not match.
const CREDENTIAL_PATTERNS = Object.freeze([
  /dfs_(?:sbx|prd|live|hst)_[0-9a-f]{20,}/g,
  /\bsk_(?:live|test)_[0-9A-Za-z]{16,}/g,
  /\bgh[pousr]_[0-9A-Za-z]{30,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\beyJ[0-9A-Za-z_-]{10,}\.[0-9A-Za-z_-]{10,}\.[0-9A-Za-z_-]{10,}/g,
]);
export function findCredentials(text) {
  const hits = [];
  for (const re of CREDENTIAL_PATTERNS) for (const m of String(text).matchAll(re)) hits.push(m[0].slice(0, 12) + '…');
  return hits;
}
