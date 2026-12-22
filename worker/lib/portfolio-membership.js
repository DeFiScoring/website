// Versioned portfolio membership across linked, watched and imported
// accounts (#844, parent #843). Pure and deterministic: no storage, no
// network. D1PortfolioStore (#229, migration 0041) holds sources and
// positions; this module defines the membership contract on top of it, so
// applied migrations stay unchanged. A later additive migration can persist
// the event log one row per event.
//
// Model
//   account identity  eip155:<chainId>:<lowercase address> (EVM); aliases and
//                     checksums collapse to one id.
//   membership event  { seq, op: join|remove|relink|correct, account_id,
//                     source, purpose, role, flags, effective_at, known_at }.
//                     The log is append-only. A delayed correction carries an
//                     earlier effective_at and a later known_at; it never
//                     rewrites an earlier event or snapshot.
//   book              { book_id, tenant_id, version, events[] }. Every
//                     accepted change increments version by exactly one.
//
// Watching an address grants nothing: no signing authority, no identity
// inference, no access to another book (authorityOf). Proof of control
// (#846) is bound to the exact account (chain + address) and purpose it was
// given for: a relink, a removal, a change of source or a change of purpose
// drops it, and only a fresh proof naming that same account and purpose
// restores it (see proofFor).

import { hashOf, opaqueRef } from './pi-hash.js';

export const SOURCES = Object.freeze(['linked', 'watched', 'imported']);
export const OPS = Object.freeze(['join', 'remove', 'relink', 'correct']);
// Source precedence when two sources report the same balance (#844):
// a linked account read beats a watched read beats an imported file row.
export const SOURCE_PRECEDENCE = Object.freeze(['linked', 'watched', 'imported']);

const CHAIN_IDS = Object.freeze({
  ethereum: 1, eth: 1, mainnet: 1, optimism: 10, op: 10, bsc: 56, polygon: 137, matic: 137,
  base: 8453, arbitrum: 42161, arb: 42161, linea: 59144, scroll: 534352, avalanche: 43114,
});

/** Canonical account id, or null when the input is not a recognisable EVM account. */
export function canonicalAccount(chain, address) {
  let cid = null;
  if (typeof chain === 'number' && Number.isInteger(chain) && chain > 0) cid = chain;
  else if (typeof chain === 'string') {
    const s = chain.trim().toLowerCase();
    const m = /^(?:eip155:)?(\d+)$/.exec(s);
    cid = m ? Number(m[1]) : CHAIN_IDS[s] ?? null;
  }
  if (!Number.isSafeInteger(cid) || cid <= 0 || typeof address !== 'string') return null;
  const a = address.trim().replace(/^[a-z]+:/i, '').toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(a)) return null;
  return `eip155:${cid}:${a}`;
}

export function emptyBook(book_id, tenant_id) {
  return { book_id, tenant_id, version: 0, events: [] };
}

/** What membership confers. Watching or importing confers nothing. */
export function authorityOf(member) {
  const b = member?.proof_binding;
  const bound = !b || (b.account_id === member.account_id && b.purpose === member.purpose);
  const proven = member?.source === 'linked' && member?.flags?.proof === true && bound;
  return { sign: false, identity: proven, other_books: false, read_this_book: true };
}

/**
 * Apply one change under a conditional update. Returns
 *   { ok: true, book, log }               the new book (version + 1)
 *   { ok: false, code, log }              conflict / forbidden / invalid
 * The log line carries only opaque references and the resulting version.
 */
export function applyChange(book, change, { tenant_id, expected_version, recovery_path = false } = {}) {
  const ref = opaqueRef('book', book.book_id);
  const refuse = (code) => ({ ok: false, code, log: { book: ref, code, version: book.version } });
  if (tenant_id !== book.tenant_id) return refuse('not_found'); // never reveal another tenant's book
  if (expected_version !== book.version) return refuse('stale_version');
  if (!OPS.includes(change?.op)) return refuse('invalid_op');
  const account_id = canonicalAccount(change.chain, change.address) ?? (typeof change.account_id === 'string' ? change.account_id : null);
  if (!account_id) return refuse('invalid_account');
  if (change.op !== 'remove' && !SOURCES.includes(change.source)) return refuse('invalid_source');
  if (!Number.isFinite(change.effective_at) || !Number.isFinite(change.known_at)) return refuse('invalid_time');
  if (change.op === 'remove') {
    const cur = currentMember(book, account_id);
    if (cur?.role === 'primary_login' && !recovery_path) return refuse('primary_login_requires_recovery');
  }
  const purpose = change.purpose ?? 'monitor';
  const proof = change.op === 'remove' ? null : proofFor(book, account_id, change, purpose);
  const ev = {
    seq: book.events.length + 1,
    op: change.op,
    account_id,
    source: change.source ?? null,
    purpose,
    role: change.role ?? 'member',
    proof_binding: proof,
    flags: {
      watch: change.source === 'watched',
      proof: proof !== null,
      include: change.flags?.include !== false,
      monitor: change.flags?.monitor !== false,
    },
    effective_at: change.effective_at,
    known_at: change.known_at,
    // Audit: who made the change (an opaque reference, never the raw id) and,
    // for a reversal, which event it reverts.
    actor: change.actor ? opaqueRef('actor', change.actor) : null,
    ...(Number.isInteger(change.reverts) ? { reverts: change.reverts } : {}),
  };
  const next = { ...book, version: book.version + 1, events: [...book.events, ev] };
  return { ok: true, book: next, log: { book: ref, account: opaqueRef('acct', account_id), op: ev.op, version: next.version, actor: ev.actor, ...(ev.reverts ? { reverts: ev.reverts } : {}) } };
}

/**
 * Reverse one earlier change by appending its inverse: the account returns to
 * the state it would have without that event. History is never edited; the
 * reversal is a new, versioned event that names the event it reverts. Every
 * rule of applyChange (tenant, version, primary login) still applies.
 */
export function revertChange(book, seq, { tenant_id, expected_version, actor, effective_at, known_at, recovery_path = false } = {}) {
  const ref = opaqueRef('book', book.book_id);
  if (tenant_id !== book.tenant_id) return { ok: false, code: 'not_found', log: { book: ref, code: 'not_found', version: book.version } };
  const target = book.events.find((e) => e.seq === seq);
  if (!target) return { ok: false, code: 'unknown_event', log: { book: ref, code: 'unknown_event', version: book.version } };
  if (book.events.some((e) => e.reverts === seq)) return { ok: false, code: 'already_reverted', log: { book: ref, code: 'already_reverted', version: book.version } };
  const without = { ...book, events: book.events.filter((e) => e.seq !== seq) };
  const prior = stateOf(without, target.account_id);
  const change = prior
    ? { op: 'relink', account_id: target.account_id, source: prior.source, purpose: prior.purpose, role: prior.role, flags: { ...prior.flags }, effective_at, known_at, actor, reverts: seq }
    : { op: 'remove', account_id: target.account_id, effective_at, known_at, actor, reverts: seq };
  return applyChange(book, change, { tenant_id, expected_version, recovery_path });
}

/**
 * Membership generation of one account: the number of events that touched it.
 * Any join, removal, relink or correction of that account moves it; changes to
 * other accounts do not. Proof of control (#846) is bound to it.
 */
export function generationOf(book, account_id) {
  return book.events.filter((e) => e.account_id === account_id).length;
}

/**
 * Wallet-link removals, for the append-only log kept outside book backups.
 * Each entry has what reconcileAfterRestore needs to re-apply it.
 */
export function removalsOf(book) {
  return book.events.filter((e) => e.op === 'remove').map((e) => ({ book_id: book.book_id, account_id: e.account_id, effective_at: e.effective_at, known_at: e.known_at }));
}

/**
 * After a restore from backup (#844, residual check 48): re-apply every
 * removal from the outside log that the restored book does not already hold,
 * so a revoked wallet link never comes back. Removals were authorized when
 * they were made, so they go through the recovery path; the tenant check and
 * version rules of applyChange still apply. Re-applying moves the account's
 * generation, which invalidates any proof bound to the restored state (#846).
 */
export function reconcileAfterRestore(book, removals, { tenant_id } = {}) {
  if (tenant_id !== book.tenant_id) return { ok: false, code: 'not_found' };
  let cur = book, applied = 0;
  for (const r of [...removals].sort((a, b) => a.known_at - b.known_at)) {
    if (r.book_id !== book.book_id) continue;
    const held = cur.events.some((e) => e.op === 'remove' && e.account_id === r.account_id && e.known_at >= r.known_at);
    if (held || !currentMember(cur, r.account_id)) continue;
    const res = applyChange(cur, { op: 'remove', account_id: r.account_id, effective_at: r.effective_at, known_at: r.known_at, actor: 'restore-reconcile' }, { tenant_id, expected_version: cur.version, recovery_path: true });
    if (!res.ok) return { ok: false, code: res.code, applied };
    cur = res.book; applied++;
  }
  return { ok: true, book: cur, applied };
}

/** The account's latest state in the log (included or not), or null if it is not a member. */
function stateOf(book, account_id) {
  const last = book.events.filter((e) => e.account_id === account_id).sort((x, y) => x.effective_at - y.effective_at || x.seq - y.seq).pop();
  return last && last.op !== 'remove' ? last : null;
}

/**
 * Proof of control for this event (#846), or null. On an account's first
 * join a linked change may carry flags.proof. After that the proof survives
 * only an unchanged linked account and purpose; a relink, an earlier removal,
 * a source change or a purpose change needs a fresh proof object that names
 * exactly this account_id and purpose. A proof never confers signing,
 * transfer or fee authority (authorityOf).
 */
function proofFor(book, account_id, change, purpose) {
  if (change.source !== 'linked' || change.flags?.proof !== true) return null;
  const seq = book.events.length + 1;
  const history = book.events.filter((e) => e.account_id === account_id);
  if (!history.length) return { account_id, purpose, since_seq: seq };
  const last = history.reduce((a, e) => (e.seq > a.seq ? e : a));
  const carried = last.op !== 'remove' && change.op !== 'relink' && last.source === 'linked' && last.flags?.proof === true
    && last.purpose === purpose && last.proof_binding?.account_id === account_id;
  if (carried) return { account_id, purpose, since_seq: last.proof_binding.since_seq };
  const fresh = change.proof;
  if (fresh && fresh.account_id === account_id && fresh.purpose === purpose) return { account_id, purpose, since_seq: seq };
  return null;
}

function currentMember(book, account_id) {
  const m = membersAt(book, Infinity, Infinity);
  return m.find((x) => x.account_id === account_id) || null;
}

/**
 * Members in force at effective time `t`, as known at `k` (bitemporal).
 * Only events with known_at <= k count; among those, the latest by
 * (effective_at, seq) at or before t decides each account.
 */
export function membersAt(book, t, k = Infinity) {
  const known = book.events.filter((e) => e.known_at <= k && e.effective_at <= t)
    .sort((a, b) => a.effective_at - b.effective_at || a.seq - b.seq);
  const state = new Map();
  for (const e of known) {
    if (e.op === 'remove') state.delete(e.account_id);
    else state.set(e.account_id, e);
  }
  return [...state.values()].filter((e) => e.flags.include).sort((a, b) => (a.account_id < b.account_id ? -1 : 1));
}

/** Version of the membership log as known at k: the sequence number of the last event known by then (0 for none). */
export function versionKnownAt(book, k = Infinity) {
  let v = 0;
  for (const e of book.events) if (e.known_at <= k && e.seq > v) v = e.seq;
  return v;
}

/** The as-operated book at t (what was in it), frozen as a snapshot with a hash. */
export function snapshotAt(book, t, k = Infinity) {
  const members = Object.freeze(membersAt(book, t, k).map((e) => Object.freeze({ account_id: e.account_id, source: e.source, purpose: e.purpose, role: e.role, flags: Object.freeze({ ...e.flags }) })));
  // The membership version the snapshot was taken from (#1018): the last event
  // known at k. It is inside the hash, so a view sealed from this snapshot can
  // be checked against the version it claims.
  const membership_version = versionKnownAt(book, k);
  const body = { book_id: book.book_id, tenant_ref: opaqueRef('tref', book.tenant_id), membership_version, effective_at: t, known_at: k === Infinity ? null : k, members };
  return Object.freeze({ ...body, snapshot_hash: hashOf(body) });
}

/**
 * Scope a request for a book (#847 endpoints). A book of another tenant and a
 * book that does not exist give the same answer, so an id never confirms
 * that someone else's portfolio exists.
 */
export function bookForTenant(books, tenant_id, book_id) {
  const b = typeof book_id === 'string' ? books.get(book_id) : undefined;
  if (!b || typeof tenant_id !== 'string' || b.tenant_id !== tenant_id) return { ok: false, code: 'not_found' };
  return { ok: true, book: b };
}

/** Accounts that were members throughout [t0, t1] as known at k: a constant cohort. */
export function constantCohort(book, t0, t1, k = Infinity) {
  const points = [t0, t1, ...book.events.map((e) => e.effective_at).filter((x) => x > t0 && x < t1)];
  let ids = null;
  for (const p of points) {
    const at = new Set(membersAt(book, p, k).map((e) => e.account_id));
    ids = ids ? new Set([...ids].filter((x) => at.has(x))) : at;
  }
  return [...(ids || [])].sort();
}

/**
 * One economic balance per (account, asset) from rows reported by several
 * sources. A consistent highest-precedence source wins; every lower row
 * that differs is kept in conflicts for review. If equally authoritative
 * rows disagree, quantity is null and all evidence is retained for review.
 * No arrival-order selection, averaging or summing imported duplicates.
 * Row: { chain, address | account_id, asset_id, quantity (decimal string), source, row_ref }
 */
function balanceAccount(r) {
  const explicit = typeof r.account_id === 'string' ? /^eip155:(\d+):(0x[0-9a-f]{40})$/i.exec(r.account_id) : null;
  const byId = explicit ? canonicalAccount(explicit[1], explicit[2]) : null;
  const byPair = canonicalAccount(r.chain, r.address);
  if (r.account_id != null && !byId) return null;
  if ((r.chain != null || r.address != null) && !byPair) return null;
  if (byId && byPair && byId !== byPair) return null;
  return byPair ?? byId;
}

// Compare decimal strings exactly, without coercing to Number, while
// retaining the winning source's original precision for display.
function comparableQuantity(q) {
  if (typeof q !== 'string' || !/^-?\d+(\.\d+)?$/.test(q)) return null;
  const neg = q.startsWith('-');
  const [whole, fractional = ''] = (neg ? q.slice(1) : q).split('.');
  const i = whole.replace(/^0+(?=\d)/, '');
  const f = fractional.replace(/0+$/, '');
  return (neg && (i !== '0' || f) ? '-' : '') + i + (f ? '.' + f : '');
}
const cmp = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const ref = (r) => String(r.row_ref ?? '');

export function resolveBalances(rows) {
  const groups = new Map();
  const rejected = [];
  for (const r of rows) {
    const id = r && balanceAccount(r);
    const normalized = comparableQuantity(r?.quantity);
    if (!id || !SOURCES.includes(r.source) || normalized === null || typeof r.asset_id !== 'string' || !r.asset_id.trim()) {
      rejected.push({ row_ref: r?.row_ref ?? null, reason: 'unrecognised row' });
      continue;
    }
    const key = id + '|' + r.asset_id;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ ...r, account_id: id, normalized });
  }
  const balances = [];
  for (const [, g] of [...groups.entries()].sort(([a], [b]) => cmp(a, b))) {
    g.sort((a, b) => SOURCE_PRECEDENCE.indexOf(a.source) - SOURCE_PRECEDENCE.indexOf(b.source) ||
      cmp(ref(a), ref(b)) || cmp(a.quantity, b.quantity));
    const win = g[0];
    const disputed = g.some((x) => x.source === win.source && x.normalized !== win.normalized);
    const conflicts = (disputed ? g : g.slice(1).filter((x) => x.normalized !== win.normalized))
      .map((x) => ({ source: x.source, quantity: x.quantity, row_ref: x.row_ref ?? null }));
    balances.push({ account_id: win.account_id, asset_id: win.asset_id, quantity: disputed ? null : win.quantity, source: win.source, rows: g.length, conflicts, review: conflicts.length > 0 });
  }
  rejected.sort((a, b) => cmp(ref(a), ref(b)));
  return { balances, rejected };
}
