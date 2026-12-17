// worker/lib/dev-keys.js — tenant-bound scoped developer keys (#798).
// ----------------------------------------------------------------------------
// Pure lifecycle over an injected store (a Map in tests; D1 later). The raw
// key exists once, in the value returned by `confirmKey`; only its SHA-256
// is kept. Sandbox and production keys have different prefixes and a
// production key cannot be issued without an approval reference.
//
//   draftKey → confirmKey (raw shown once) | cancelDraft (nothing issued)
//   rotateKey → new key, old key valid only for a bounded overlap
//   revokeKey → refused from the next request on
//   (rotate and revoke need an active key admin of the key's own tenant;
//    anyone else gets `not_found`, so a key id reveals nothing: S12 #798 c23)
//   authenticate → { tenant, key_id, env, scopes, kinds, books } or a refusal
//   tenantResolver → the `tenant` object the /api/v2 resolver (#797, PR #898)
//     expects: { tenant_id, kinds, books, quota: { take() } }
//   quotaFor → counted or refused; a lost counter refuses, never estimates
//
// Recovered from S15's branch claude/eloquent-lamport-b2r2wt (0ba3f75c),
// which never reached main, and ported to #898's resolver contract (S10).
//
// Server-side secrets (the HMAC pepper) come from a Cloudflare secret binding
// passed in by the caller; this module never reads env itself.
// ----------------------------------------------------------------------------

import { sha256 } from '@noble/hashes/sha2.js';
import { hmac } from '@noble/hashes/hmac.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';

/** Read scopes a key can hold. No write, export, signing or AI scope exists. */
export const SCOPES = Object.freeze(['ratings:read', 'evidence:read', 'stress:run', 'reports:status']);
/** Subject kinds of the /api/v2 resolver (#797). Book-scoped kinds need a book. */
export const KINDS = Object.freeze(['wallet', 'protocol', 'asset', 'portfolio']);
export const PUBLIC_KINDS = Object.freeze(['protocol', 'asset']);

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
    key_id: rec.key_id, label: rec.label, env: rec.env, prefix: rec.prefix, tenant: rec.tenant,
    scopes: [...rec.scopes], kinds: [...rec.kinds], books: [...rec.books], created_at: rec.created_at, expires_at: rec.expires_at,
    revoked_at: rec.revoked_at ?? null, rotated_to: rec.rotated_to ?? null, last_used_day: rec.last_used_day ?? null,
  };
}

function validateRequest(req, now) {
  if (!req.tenant) return fail('tenant_required');
  if (!['sandbox', 'production'].includes(req.env)) return fail('invalid_env');
  if (req.env === 'production' && !req.approval_ref) return fail('production_needs_approval');
  if (!Array.isArray(req.scopes) || !req.scopes.length || !req.scopes.every((s) => SCOPES.includes(s))) return fail('invalid_scope');
  if (!Array.isArray(req.books)) return fail('invalid_books');
  const kinds = req.kinds ?? PUBLIC_KINDS;
  if (!Array.isArray(kinds) || !kinds.length || !kinds.every((k) => KINDS.includes(k))) return fail('invalid_kinds');
  if (kinds.some((k) => !PUBLIC_KINDS.includes(k)) && !req.books.length) return fail('book_scoped_kind_needs_book');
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
  store.drafts.set(draft_id, { ...req, tenantBooks: undefined, draft_id, created_at: now, draft_expires_at: now + DRAFT_TTL_MS });
  return { ok: true, draft_id, preview: { env: req.env, scopes: [...req.scopes], kinds: [...(req.kinds ?? PUBLIC_KINDS)], books: [...req.books], expires_at: req.expires_at } };
}

export function cancelDraft(store, draft_id) {
  return { ok: true, cancelled: store.drafts.delete(draft_id) };
}

/** Step 2: issue. The returned `raw` is the only copy anywhere. */
export function confirmKey(store, draft_id, { now, random, pepper, actor }) {
  const d = store.drafts.get(draft_id);
  if (!d) return fail('no_draft');
  store.drafts.delete(draft_id);
  if (now > d.draft_expires_at) return fail('draft_expired');
  if (actor !== d.created_by) return fail('not_draft_owner');
  const raw = PREFIX[d.env] + random(SECRET_HEX / 2);
  if (!KEY_RE.test(raw)) throw new Error('random() must return hex');
  const key_id = 'key_' + random(8);
  const rec = {
    key_id, label: d.label, env: d.env, tenant: d.tenant, prefix: raw.slice(0, PREFIX[d.env].length + 4),
    hash: digest(raw, pepper), scopes: [...d.scopes], kinds: [...(d.kinds ?? PUBLIC_KINDS)], books: [...d.books], created_by: d.created_by,
    approval_ref: d.approval_ref ?? null, created_at: now, expires_at: d.expires_at, revoked_at: null, rotated_to: null,
  };
  store.keys.set(key_id, rec);
  store.byHash.set(rec.hash, key_id);
  audit(store, { at: now, actor, action: 'key.create', key_id, env: rec.env });
  return { ok: true, raw, display_once: true, key: redact(rec) };
}

/** New key with the same grants; the old one keeps working for `overlap_ms` only. */
export function rotateKey(store, key_id, { now, random, pepper, actor, overlap_ms, isKeyAdmin }) {
  const old = store.keys.get(key_id);
  if (!old || old.revoked_at != null || !canManage(old, actor, isKeyAdmin)) return fail('not_found');
  if (old.rotated_to) return fail('already_rotated');
  if (!Number.isInteger(overlap_ms) || overlap_ms < 0 || overlap_ms > MAX_OVERLAP_MS) return fail('invalid_overlap');
  const d = draftKey(store, { tenant: old.tenant, env: old.env, scopes: old.scopes, kinds: old.kinds, books: old.books, tenantBooks: old.books,
    expires_at: old.expires_at > now ? old.expires_at : now + 30 * 24 * 3600_000, label: old.label, created_by: actor, approval_ref: old.approval_ref }, { now, random });
  if (!d.ok) return d;
  const c = confirmKey(store, d.draft_id, { now, random, pepper, actor });
  if (!c.ok) return c;
  old.rotated_to = c.key.key_id;
  old.expires_at = Math.min(old.expires_at, now + overlap_ms);
  audit(store, { at: now, actor, action: 'key.rotate', key_id, to: c.key.key_id, overlap_ms });
  return c;
}

/**
 * Only an active key admin of the key's own tenant may rotate or revoke it.
 * `isKeyAdmin(tenant, actor)` comes from the membership store. A missing
 * callback refuses: there is no default that lets anyone through.
 */
function canManage(k, actor, isKeyAdmin) {
  if (!actor || typeof isKeyAdmin !== 'function') return false;
  try { return isKeyAdmin(k.tenant, actor) === true; } catch { return false; }
}

export function revokeKey(store, key_id, { now, actor, isKeyAdmin }) {
  const k = store.keys.get(key_id);
  // Another tenant's key answers exactly like a nonexistent one.
  if (!k || !canManage(k, actor, isKeyAdmin)) return fail('not_found');
  if (k.revoked_at == null) k.revoked_at = now;
  audit(store, { at: now, actor, action: 'key.revoke', key_id });
  return { ok: true, key: redact(k) };
}

/** Bearer value → authority, or a refusal. Checks every request. */
export function authenticate(store, raw, { now, pepper, isActiveMember }) {
  if (typeof raw !== 'string' || !KEY_RE.test(raw)) return fail('unauthenticated');
  const key_id = store.byHash.get(digest(raw, pepper));
  const k = key_id && store.keys.get(key_id);
  if (!k) return fail('unauthenticated');
  if (k.revoked_at != null && now >= k.revoked_at) return fail('revoked');
  if (now >= k.expires_at) return fail('expired');
  // Permission loss: a key dies with its creator's membership in the tenant.
  if (!isActiveMember(k.tenant, k.created_by)) return fail('permission_lost');
  return { ok: true, auth: { tenant: k.tenant, key_id: k.key_id, env: k.env, scopes: [...k.scopes], kinds: [...k.kinds], books: [...k.books] } };
}

/**
 * The `tenant(request, env)` dependency of handleRatingsV2 (#797, PR #898).
 * Reads `Authorization: Bearer <key>` only (never a query string), checks the
 * key on every request, and returns { tenant_id, kinds, books, quota } or
 * null. `scope` is the scope the route needs; a key without it gets null.
 * The pepper comes from a Cloudflare secret binding named by the caller.
 */
export function tenantResolver({ store, counter, limitPerDay, pepperBinding = 'DEV_KEY_PEPPER', isActiveMember, now = () => Date.now() }) {
  return async function tenant(request, env, scope = 'ratings:read') {
    const h = request.headers.get('authorization') || '';
    const m = /^Bearer (dfs_(?:sbx|prd)_[0-9a-f]{40})$/.exec(h);
    if (!m) return null;
    const pepper = env && env[pepperBinding];
    if (!pepper) return null;                       // no secret bound: nothing authenticates
    const t = now();
    const a = authenticate(store, m[1], { now: t, pepper, isActiveMember });
    if (!a.ok || !a.auth.scopes.includes(scope)) return null;
    const q = quotaFor(counter, { limitPerDay });
    return {
      tenant_id: a.auth.tenant, key_id: a.auth.key_id, env: a.auth.env,
      kinds: [...a.auth.kinds], books: [...a.auth.books],
      quota: {
        async take() {
          try { return q.consume({ key_id: a.auth.key_id, now: t }); }
          catch { return { ok: false, retry_after_s: 60, reason: 'counter_unavailable' }; }  // fail closed, no estimate
        },
      },
    };
  };
}

/**
 * Quota counter adapter for ratings-v2. `counter` is a Durable Object stub
 * or a fixture with `increment(key, day) → number`. If it throws, the request
 * is refused and no usage is recorded or estimated.
 */
export function quotaFor(counter, { limitPerDay }) {
  return {
    consume({ key_id, now }) {
      const day = new Date(now).toISOString().slice(0, 10);
      const n = counter.increment(key_id, day);          // throws when unavailable
      if (!Number.isInteger(n)) throw new Error('counter returned no count');
      if (n > limitPerDay) {
        const reset = Date.parse(day + 'T00:00:00Z') + 86_400_000;
        return { ok: false, retry_after_s: Math.ceil((reset - now) / 1000) };
      }
      return { ok: true, remaining: limitPerDay - n };
    },
  };
}

/** Usage chart rows. A missing day is null (unknown), never 0. */
export function usageSeries(counter, key_id, days) {
  return days.map((day) => {
    let n = null, reason = null;
    try { n = counter.read(key_id, day); } catch { reason = 'counter_unavailable'; }
    if (n == null && !reason) reason = 'not_recorded';
    return { day, requests: n, reason };
  });
}

function audit(store, e) { store.audit.push(e); }

export function emptyKeyStore() {
  return { drafts: new Map(), keys: new Map(), byHash: new Map(), audit: [] };
}

// Credential scanner for examples, diagnostics, logs and browser history.
// Matches our key shapes and common provider tokens. A placeholder such as
// dfs_sbx_<your key> or dfs_sbx_xxxxxxxx… does not match.
const CREDENTIAL_PATTERNS = Object.freeze([
  /dfs_(?:sbx|prd|live)_[0-9a-f]{20,}/g,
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
