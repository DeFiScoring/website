// assets/js/pro/book-return.js
// Mobile return to the same selected portfolio (#845, parent #843).
//
// Before the browser hands off to a wallet app (add to book, optional proof),
// the page saves which book was open, its membership version, the selected
// accounts, the filters and the pending action. On return the same book is
// reopened with the same selection and filters, whatever wallet the app now
// reports as active: a changed wallet never switches the book or selects all
// exposed accounts. The saved state is one-use and expires.
//
//   canceled proof     same book, prior selection, pending action dropped
//   changed address    same book; the pending action needs confirmation
//   duplicate account  same book; nothing is added twice
//   membership moved   same book; selection kept only for current members,
//                      and the page must reload the new revision
//
// Pure over an injected Storage (sessionStorage in the browser, a Map-backed
// shim in tests). No network, no signing.

export const RETURN_KEY = "defiscoring.pro.book-return";
export const RETURN_SCHEMA = "book-return/1";
const DEFAULT_TTL_MS = 15 * 60_000;

const lower = (a) => String(a || "").toLowerCase();

export function saveBeforeHandoff(storage, { book_id, membership_version, selection = [], filters = {}, pending = null, now, ttl_ms = DEFAULT_TTL_MS }) {
  if (!book_id || !Number.isInteger(membership_version)) return { ok: false, code: "invalid_state" };
  const state = {
    schema: RETURN_SCHEMA, book_id, membership_version,
    selection: [...selection].map(lower).sort(), filters: { ...filters },
    pending: pending ? { action: pending.action, account: lower(pending.account), purpose: pending.purpose ?? null } : null,
    saved_at: now, expires_at: now + ttl_ms,
  };
  try { storage.setItem(RETURN_KEY, JSON.stringify(state)); } catch { return { ok: false, code: "storage_unavailable" }; }
  return { ok: true, state };
}

/**
 * current: { membership_version, members: [addresses] } for the saved book, read now.
 * wallet:  { address } the wallet app reports on return, or null.
 * outcome: 'approved' | 'canceled' | null.
 */
export function recoverOnReturn(storage, { now, current, wallet = null, outcome = null }) {
  let raw = null;
  try { raw = storage.getItem(RETURN_KEY); storage.removeItem(RETURN_KEY); } catch { return { ok: false, code: "storage_unavailable" }; }
  if (!raw) return { ok: false, code: "nothing_to_recover" };
  let s;
  try { s = JSON.parse(raw); } catch { return { ok: false, code: "unreadable" }; }
  if (s.schema !== RETURN_SCHEMA) return { ok: false, code: "unreadable" };
  if (!(now <= s.expires_at)) return { ok: false, code: "expired", book_id: s.book_id };
  const members = new Set((current?.members || []).map(lower));
  const stale = current?.membership_version !== s.membership_version;
  const selection = stale ? s.selection.filter((a) => members.has(a)) : s.selection;
  const out = { ok: true, book_id: s.book_id, selection, filters: s.filters, stale, reload: stale, pending: null, notice: null };
  if (!s.pending) return out;
  if (outcome === "canceled") { out.notice = s.pending.action === "proof" ? "proof_canceled" : "add_canceled"; return out; }
  if (wallet && lower(wallet.address) !== s.pending.account) { out.pending = { ...s.pending, state: "needs_confirmation", reported: lower(wallet.address) }; out.notice = "changed_account"; return out; }
  if (s.pending.action === "add" && members.has(s.pending.account)) { out.notice = "duplicate"; return out; }
  out.pending = { ...s.pending, state: outcome === "approved" ? "ready" : "needs_confirmation" };
  return out;
}

/** Map-backed Storage for tests and browsers that deny sessionStorage. */
export function memoryStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
}
