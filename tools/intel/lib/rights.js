/*
 * Licensing and usage rights for the isolated internal engineering-intelligence
 * system (INT-023, #1091). Pure ESM: no network, no imports from worker/.
 *
 * Six uses are tracked separately for every canonical item (see crosswalk.js):
 *
 *   storage · indexing · rag · training · commercial · redistribution
 *
 * Each use has its own record: granted, denied or unresolved, with the source
 * of the right, a licence reference, the grantor and a validity window.
 *
 * Rules:
 *   - Default deny. A use with no record is `unresolved` and is not permitted.
 *   - No use implies another. A storage grant says nothing about indexing.
 *     Some uses also REQUIRE others (indexing needs storage; rag needs
 *     indexing), so a permitted rag use needs all three granted.
 *   - Identity comes from the crosswalk. A name that resolves to `pending` or
 *     `unknown` is denied; an alias cannot escape a denial on its canonical,
 *     and a copy at another uri inherits nothing until a reviewer merges it.
 *   - Across a merged group the most restrictive record wins: any denial or
 *     revocation denies, any explicit unresolved blocks, otherwise one valid
 *     grant permits.
 *   - Derived items are capped by their parents: a use is permitted only if it
 *     is permitted for the child (or the child has no records and inherits)
 *     AND for every parent, recursively.
 *   - Revocation is an event effective from its time. It denies from then on,
 *     and returns the list of every name and derived item to purge or re-check.
 *   - The ledger is an append-only event log; every answer is a pure function
 *     of (log, crosswalk, time), so replaying the log gives the same answers.
 */
import { resolve as xwResolve, namesOf, canonicalIdsAt } from './crosswalk.js';

export const RIGHTS_VERSION = 'intel-rights/1';
export const USES = Object.freeze(['storage', 'indexing', 'rag', 'training', 'commercial', 'redistribution']);
export const STATES = Object.freeze(['granted', 'denied', 'unresolved']);
export const SOURCES = Object.freeze(['licence', 'contract', 'owner_decision', 'internal_authored']);
/** Uses a use cannot be exercised without. Granting one never grants another. */
export const REQUIRES = Object.freeze({
  storage: [], indexing: ['storage'], rag: ['storage', 'indexing'], training: ['storage'],
  commercial: ['storage'], redistribution: ['storage'],
});
/** What a revocation of each use obliges downstream systems to do. */
export const REVOCATION_ACTIONS = Object.freeze({
  storage: 'delete_stored_copies', indexing: 'purge_from_index', rag: 'exclude_from_retrieval',
  training: 'exclude_from_training_sets', commercial: 'halt_commercial_use', redistribution: 'halt_redistribution',
});
export const REASONS = Object.freeze([
  'granted', 'no_record', 'explicitly_unresolved', 'denied', 'revoked', 'expired', 'member_not_covered',
  'requirement_not_met', 'parent_not_permitted', 'identity_pending', 'identity_unknown', 'derivation_cycle',
  'invalid_use', 'invalid_time',
]);
export const REJECTIONS = Object.freeze([
  'invalid_use', 'invalid_state', 'invalid_source', 'invalid_field', 'invalid_time', 'invalid_window',
  'missing_licence_ref', 'identity_pending', 'identity_unknown', 'not_authorized', 'derivation_cycle', 'self_derivation',
  'regrant_not_after_revocation', 'licence_ref_revoked',
]);

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
// A real instant: Date.parse rolls 30 February into March, which would lengthen a right.
const isTime = (t) => typeof t === 'string' && ISO.test(t) && !Number.isNaN(Date.parse(t)) && new Date(Date.parse(t)).toISOString().slice(0, 19) === t.slice(0, 19);
/** One licence under two spellings is one licence. */
const sameLicence = (a, b) => typeof a === 'string' && typeof b === 'string' && plain(a) === plain(b);
const plain = (s) => s.normalize('NFKC').replace(/[\s\p{Cf}]+/gu, ' ').trim().toLowerCase();
const ms = (t) => Date.parse(t);
const TEXT = (s, max = 512) => typeof s === 'string' && s.length > 0 && s.length <= max && !/[\u0000-\u001f]/.test(s);
// Restrictiveness when events share an effective time: the stricter one is applied last and wins.
const STRICT = { granted: 0, unresolved: 1, denied: 2, revoked: 3 };

export function createLedger() { return { version: RIGHTS_VERSION, log: [] }; }

/** Resolve a ref through the crosswalk to exactly one canonical, or a rejection code. */
function identity(xw, ref) {
  const r = xwResolve(xw, ref);
  if (r.status === 'pending') return { code: 'identity_pending', options: r.options };
  if (r.status !== 'resolved') return { code: 'identity_unknown' };
  return { id: r.canonical_id };
}

function recordedScope(xw, ids, at, certain = false) {
  return [...new Set(ids.flatMap((id) => canonicalIdsAt(xw, id, at, { certain })))].sort();
}

function rightScope(xw, event) {
  return event.subjects ?? recordedScope(xw, [event.subject], event.recorded_at ?? event.at, event.state === 'granted');
}

function groupScope(xw, ids) {
  return [...new Set(ids.flatMap((id) => namesOf(xw, id).canonical_ids))].sort();
}

/**
 * Record a right for one use of one item. `authorize(recorded_by)` is injected
 * (rights stewards are an INT-026 role) and denies by default.
 * record = { subject, use, state, source, licence_ref, grantor, valid_from, valid_until?, recorded_by, recorded_at, note? }
 */
export function recordRight(ledger, xw, rec, { authorize = () => false } = {}) {
  if (!rec || typeof rec !== 'object') return { ok: false, rejection: { code: 'invalid_field', field: 'record' } };
  if (!USES.includes(rec.use)) return { ok: false, rejection: { code: 'invalid_use' } };
  if (!STATES.includes(rec.state)) return { ok: false, rejection: { code: 'invalid_state' } };
  if (!SOURCES.includes(rec.source)) return { ok: false, rejection: { code: 'invalid_source' } };
  for (const f of ['grantor', 'recorded_by']) if (!TEXT(rec[f], 200)) return { ok: false, rejection: { code: 'invalid_field', field: f } };
  if (rec.state === 'granted' && !TEXT(rec.licence_ref, 500)) return { ok: false, rejection: { code: 'missing_licence_ref' } };
  if (rec.licence_ref != null && !TEXT(rec.licence_ref, 500)) return { ok: false, rejection: { code: 'invalid_field', field: 'licence_ref' } };
  if (!isTime(rec.valid_from) || !isTime(rec.recorded_at)) return { ok: false, rejection: { code: 'invalid_time' } };
  if (rec.valid_until != null && (!isTime(rec.valid_until) || ms(rec.valid_until) <= ms(rec.valid_from))) return { ok: false, rejection: { code: 'invalid_window' } };
  if (authorize(rec.recorded_by) !== true) return { ok: false, rejection: { code: 'not_authorized' } };
  const who = identity(xw, rec.subject);
  if (who.code) return { ok: false, rejection: { code: who.code } };
  const subjects = namesOf(xw, who.id).canonical_ids;
  // Re-grant after revocation (owner decision 2026-12-19): any authorised steward may
  // re-enable a revoked use, but only with a grant that starts after the latest revocation
  // and cites a licence reference not granted for that use before it.
  if (rec.state === 'granted') {
    const members = new Set(subjects);
    const covers = (event) => rightScope(xw, event).some((id) => members.has(id));
    const revs = ledger.log.filter((e) => e.type === 'revocation_recorded' && e.uses.includes(rec.use) && covers(e));
    if (revs.length) {
      // Latest by effect for the start date; latest by record for the licence, since a
      // revocation recorded later may take effect earlier.
      const last = { at: revs.reduce((m, e) => (ms(e.at) > ms(m.at) ? e : m)).at, seq: Math.max(...revs.map((e) => e.seq)) };
      if (ms(rec.valid_from) <= ms(last.at)) return { ok: false, rejection: { code: 'regrant_not_after_revocation' } };
      const before = ledger.log.filter((e) => e.type === 'right_recorded' && e.use === rec.use && e.state === 'granted' && covers(e) && e.seq < last.seq).map((e) => e.licence_ref);
      if (before.some((ref) => sameLicence(ref, rec.licence_ref))) return { ok: false, rejection: { code: 'licence_ref_revoked' } };
    }
  }
  const ev = {
    type: 'right_recorded', seq: ledger.log.length, subject: who.id, subjects, use: rec.use, state: rec.state, source: rec.source,
    licence_ref: rec.licence_ref ?? null, grantor: rec.grantor, valid_from: rec.valid_from, valid_until: rec.valid_until ?? null,
    recorded_by: rec.recorded_by, recorded_at: rec.recorded_at, note: rec.note ?? null,
  };
  ledger.log.push(ev);
  return { ok: true, seq: ev.seq, subject: who.id };
}

/** Record that `child` was derived from `parents` (for example knowledge from evidence). */
export function recordDerivation(ledger, xw, { child, parents, recorded_by, recorded_at }, { authorize = () => false } = {}) {
  if (!Array.isArray(parents) || !parents.length) return { ok: false, rejection: { code: 'invalid_field', field: 'parents' } };
  if (!TEXT(recorded_by, 200)) return { ok: false, rejection: { code: 'invalid_field', field: 'recorded_by' } };
  if (!isTime(recorded_at)) return { ok: false, rejection: { code: 'invalid_time' } };
  if (authorize(recorded_by) !== true) return { ok: false, rejection: { code: 'not_authorized' } };
  const c = identity(xw, child);
  if (c.code) return { ok: false, rejection: { code: c.code, field: 'child' } };
  const ps = [];
  for (const p of parents) {
    const r = identity(xw, p);
    if (r.code) return { ok: false, rejection: { code: r.code, field: 'parents' } };
    ps.push(r.id);
  }
  const finalOf = (id) => namesOf(xw, id).canonical_id;
  if (ps.some((p) => finalOf(p) === finalOf(c.id))) return { ok: false, rejection: { code: 'self_derivation' } };
  // Refuse a cycle: no parent may already descend from the child.
  const desc = new Set(descendants(ledger, xw, c.id).map(finalOf));
  if (ps.some((p) => desc.has(finalOf(p)))) return { ok: false, rejection: { code: 'derivation_cycle' } };
  const ev = { type: 'derivation_recorded', seq: ledger.log.length, child: c.id, parents: [...new Set(ps)].sort(),
    child_scope: groupScope(xw, [c.id]), parent_scope: groupScope(xw, ps), recorded_by, recorded_at };
  ledger.log.push(ev);
  return { ok: true, seq: ev.seq };
}

/**
 * Revoke one or more uses of an item from `at`. Returns the propagation plan:
 * every canonical id and alias in the item's merged group, every derived item,
 * and the action each revoked use requires.
 */
export function revoke(ledger, xw, { subject, uses = USES, reason, revoked_by, at }, { authorize = () => false } = {}) {
  if (!Array.isArray(uses) || !uses.length || !uses.every((u) => USES.includes(u))) return { ok: false, rejection: { code: 'invalid_use' } };
  if (!TEXT(reason, 1000)) return { ok: false, rejection: { code: 'invalid_field', field: 'reason' } };
  if (!TEXT(revoked_by, 200)) return { ok: false, rejection: { code: 'invalid_field', field: 'revoked_by' } };
  if (!isTime(at)) return { ok: false, rejection: { code: 'invalid_time' } };
  if (authorize(revoked_by) !== true) return { ok: false, rejection: { code: 'not_authorized' } };
  // A revocation must land even on an ambiguous name: revoke every option it could mean.
  const r = xwResolve(xw, subject);
  if (r.status === 'unknown') return { ok: false, rejection: { code: 'identity_unknown' } };
  const targets = r.status === 'resolved' ? [r.canonical_id] : r.options;
  const revokedUses = [...new Set(uses)].sort((a, b) => USES.indexOf(a) - USES.indexOf(b));
  // Revoking a use also stops every use that requires it.
  const closed = USES.filter((u) => revokedUses.includes(u) || REQUIRES[u].some((q) => revokedUses.includes(q)));
  const seqs = [];
  for (const t of targets) {
    const ev = { type: 'revocation_recorded', seq: ledger.log.length, subject: t, subjects: namesOf(xw, t).canonical_ids,
      uses: revokedUses, reason, revoked_by, at, ambiguous: r.status === 'pending' };
    ledger.log.push(ev);
    seqs.push(ev.seq);
  }
  return { ok: true, seqs, plan: propagation(ledger, xw, targets, closed) };
}

/** Build the purge/re-check plan for revoked uses on `targets`. */
export function propagation(ledger, xw, targets, uses) {
  const actions = uses.map((u) => ({ use: u, action: REVOCATION_ACTIONS[u] }));
  const groups = new Map();
  for (const t of targets) { const n = namesOf(xw, t); groups.set(n.canonical_id, n); }
  const derived = new Map();
  for (const t of targets) for (const d of descendants(ledger, xw, t)) { const n = namesOf(xw, d); if (!groups.has(n.canonical_id)) derived.set(n.canonical_id, n); }
  const row = (n) => ({ canonical_id: n.canonical_id, canonical_ids: n.canonical_ids, aliases: n.aliases, actions });
  return {
    items: [...groups.values()].map(row).sort((a, b) => a.canonical_id.localeCompare(b.canonical_id)),
    derived: [...derived.values()].map(row).sort((a, b) => a.canonical_id.localeCompare(b.canonical_id)),
  };
}

/** Complete a crosswalk split's INT-029 re-check list with transitive rights derivations. */
export function splitRecheck(ledger, xw, { canonical_ids, aliases, pending_aliases }) {
  const affected = new Set(canonical_ids);
  const derived = new Set();
  const derivedAliases = new Set(aliases);
  for (const id of canonical_ids) for (const child of descendants(ledger, xw, id)) {
    const group = namesOf(xw, child);
    for (const member of group.canonical_ids) if (!affected.has(member)) derived.add(member);
    for (const alias of group.aliases) derivedAliases.add(alias);
  }
  return { canonical_ids: [...affected].sort(), derived: [...derived].sort(), aliases: [...derivedAliases].sort(),
    pending_aliases: [...pending_aliases].sort(), uses: [...USES] };
}

function derivationScope(xw, event) {
  return {
    children: event.child_scope ?? recordedScope(xw, [event.child], event.recorded_at),
    certainChildren: event.child_scope ?? recordedScope(xw, [event.child], event.recorded_at, true),
    parents: event.parent_scope ?? recordedScope(xw, event.parents, event.recorded_at),
  };
}

/** Every item derived (transitively) from `id`'s merged group. */
export function descendants(ledger, xw, id) {
  const finalOf = (x) => namesOf(xw, x).canonical_id;
  const edges = ledger.log.filter((e) => e.type === 'derivation_recorded').map((e) => derivationScope(xw, e));
  const seen = new Set(); const out = [];
  const root = finalOf(id);
  const queue = [root];
  while (queue.length) {
    const cur = queue.shift();
    for (const e of edges) {
      if (!e.parents.some((p) => finalOf(p) === cur)) continue;
      for (const child of e.children) {
        const c = finalOf(child);
        if (seen.has(c) || c === root) continue;
        seen.add(c); out.push(c); queue.push(c);
      }
    }
  }
  return out.sort();
}

/* The state of one use on one merged group at time t, from its own records only. `inherited`
 * lists the members whose permission comes from their parents (evaluate checks the parents).
 * Every member must be covered: merging an item nobody holds a right for with a granted one
 * must not make it usable. */
function ownState(ledger, xw, group, use, t, inherited) {
  const members = new Set(group.canonical_ids);
  const evs = [];
  for (const e of ledger.log) {
    if (e.type === 'right_recorded' && e.use === use && rightScope(xw, e).some((id) => members.has(id))) evs.push({ at: e.valid_from, kind: e.state, e });
    else if (e.type === 'revocation_recorded' && e.uses.includes(use) && rightScope(xw, e).some((id) => members.has(id))) evs.push({ at: e.at, kind: 'revoked', e });
  }
  if (!evs.length) return { state: 'unresolved', reason: 'no_record', records: false };
  // A revocation in effect ends every grant that was on the ledger before it, including one
  // whose start date is later. Only a grant recorded afterwards (recordRight's rules) can lift it.
  const lastRevoked = Math.max(-1, ...evs.filter((x) => x.kind === 'revoked' && ms(x.at) <= ms(t)).map((x) => x.e.seq));
  const effective = evs.filter((x) => ms(x.at) <= ms(t) && !(x.kind === 'granted' && x.e.seq < lastRevoked));
  const covers = (x, id) => rightScope(xw, x.e).includes(id);
  // The latest effective event at t (ties: stricter wins) under each name, for each member it covers.
  // Per member too, because after a split a grant of one side must not hide the denial that still
  // holds for the other when the two are merged again.
  const latest = new Map();
  for (const x of effective.sort((a, b) => ms(a.at) - ms(b.at) || STRICT[a.kind] - STRICT[b.kind] || a.e.seq - b.e.seq)) for (const id of members) if (covers(x, id)) latest.set(`${x.e.subject}\n${id}`, x);
  // A revocation holds for each member it covered until a right recorded after it, and taking
  // effect after it, covers that member. The later right may name the group's survivor instead.
  const lifted = (rev) => rightScope(xw, rev.e).filter((id) => members.has(id)).every((id) => effective.some((x) =>
    x.kind !== 'revoked' && x.e.seq > rev.e.seq && ms(x.at) > ms(rev.at) && covers(x, id)));
  const revoked = effective.filter((x) => x.kind === 'revoked' && !lifted(x));
  if (revoked.length) return { state: 'denied', reason: 'revoked', records: true, seq: revoked[0].e.seq };
  const now = [...new Set(latest.values())];
  const strict = (k) => now.filter((x) => x.kind === k);
  if (strict('denied').length) return { state: 'denied', reason: 'denied', records: true, seq: strict('denied')[0].e.seq };
  if (strict('unresolved').length) return { state: 'unresolved', reason: 'explicitly_unresolved', records: true };
  const valid = strict('granted').filter((x) => x.e.valid_until == null || ms(t) < ms(x.e.valid_until));
  const isCovered = (id) => valid.some((x) => covers(x, id)) || (inherited.has(id) && !evs.some((x) => covers(x, id)));
  if (valid.length && !group.canonical_ids.every(isCovered)) return { state: 'unresolved', reason: 'member_not_covered', records: true };
  if (valid.length) return { state: 'granted', reason: 'granted', records: true, seq: valid[0].e.seq };
  if (strict('granted').length) return { state: 'unresolved', reason: 'expired', records: true };
  return { state: 'unresolved', reason: 'no_record', records: true }; // only future-dated records
}

/**
 * Is `use` permitted for `ref` at time `at`? Returns
 * { permitted, state, reason, use, canonical_id?, via? }. Default deny.
 */
export function evaluate(ledger, xw, ref, use, at, _path = []) {
  if (!USES.includes(use)) return { permitted: false, state: 'denied', reason: 'invalid_use', use };
  if (!isTime(at)) return { permitted: false, state: 'denied', reason: 'invalid_time', use };
  const who = identity(xw, ref);
  if (who.code) return { permitted: false, state: 'denied', reason: who.code, use };
  const group = namesOf(xw, who.id);
  const id = group.canonical_id;
  if (_path.includes(id)) return { permitted: false, state: 'denied', reason: 'derivation_cycle', use, canonical_id: id };
  // Required uses first: rag needs indexing and storage, and so on.
  for (const q of REQUIRES[use]) {
    const r = evaluate(ledger, xw, id, q, at, _path);
    if (!r.permitted) return { permitted: false, state: 'denied', reason: 'requirement_not_met', use, canonical_id: id, via: { use: q, reason: r.reason } };
  }
  // Parents cap the child.
  const parents = new Set();
  let uncertainInheritance = false;
  const members = new Set(group.canonical_ids);
  const inherited = new Set();
  for (const e of ledger.log) if (e.type === 'derivation_recorded') {
    const scope = derivationScope(xw, e);
    if (!scope.children.some((child) => members.has(child))) continue;
    if (!scope.certainChildren.some((child) => members.has(child))) uncertainInheritance = true;
    for (const child of scope.certainChildren) inherited.add(child);
    for (const p of scope.parents) parents.add(namesOf(xw, p).canonical_id);
  }
  const own = ownState(ledger, xw, group, use, at, inherited);
  if (own.state === 'denied') return { permitted: false, state: 'denied', reason: own.reason, use, canonical_id: id };
  for (const p of [...parents].sort()) {
    const r = evaluate(ledger, xw, p, use, at, [..._path, id]);
    if (!r.permitted) return { permitted: false, state: r.state === 'denied' ? 'denied' : 'unresolved', reason: r.reason === 'derivation_cycle' ? 'derivation_cycle' : 'parent_not_permitted', use, canonical_id: id, via: { parent: p, reason: r.reason } };
  }
  // With parents and no own record, the child inherits the parents' permission; otherwise its own record decides.
  if (parents.size && !own.records && !uncertainInheritance && !group.canonical_ids.every((m) => inherited.has(m))) {
    return { permitted: false, state: 'unresolved', reason: 'member_not_covered', use, canonical_id: id };
  }
  if (parents.size && !own.records && !uncertainInheritance) return { permitted: true, state: 'granted', reason: 'granted', use, canonical_id: id, via: { inherited_from: [...parents].sort() } };
  if (own.state === 'granted') return { permitted: true, state: 'granted', reason: 'granted', use, canonical_id: id };
  return { permitted: false, state: 'unresolved', reason: own.reason, use, canonical_id: id };
}

/** The full rights matrix for one item at one time. */
export function matrix(ledger, xw, ref, at) {
  return Object.fromEntries(USES.map((u) => [u, evaluate(ledger, xw, ref, u, at)]));
}

/** Permit an operation only if every listed use is permitted (for example ['redistribution', 'commercial']). */
export function permits(ledger, xw, ref, uses, at) {
  const results = uses.map((u) => evaluate(ledger, xw, ref, u, at));
  return { permitted: results.length > 0 && results.every((r) => r.permitted), results };
}

/** A filter for pipelines: keep only refs for which `use` is permitted; report the rest. */
export function gate(ledger, xw, refs, use, at) {
  const allowed = []; const blocked = [];
  for (const ref of refs) { const r = evaluate(ledger, xw, ref, use, at); (r.permitted ? allowed : blocked).push({ ref, ...r }); }
  return { allowed, blocked };
}
