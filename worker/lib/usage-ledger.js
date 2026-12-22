// Per-payer budget reservation (#858) and the settlement journal (#859), parent #843.
//
// One PayerLedger instance is the state of one paying scope. It is written to
// run inside a single SQLite-backed Durable Object (one object per payer), so
// every method is synchronous and serialized; D1 is only a reporting
// projection of `journal`. Nothing here performs inference or moves money:
// amounts are integer nano-USD on a synthetic tariff.
//
// Invariants
//   - No dispatch without a reserved hold; the sum of task allocations is at
//     most the signed maximum.
//   - The same idempotency key returns the original job; the same key with a
//     different fingerprint (scope, tariff, maximum) conflicts.
//   - held + captured never exceeds any nested cap (payer, member, book,
//     period, invoice capacity). Caps are read from this object's state, never
//     from a cached total.
//   - A job settles once. Duplicate callbacks, retries and refunds are
//     idempotent by their own ids. An unknown outcome blocks re-execution.
//   - Any reconciliation difference freezes further paid dispatch.
//   - No hold without an explicit price acceptance that covers it: same
//     member, revision and tariff, a maximum at or above the hold, unexpired
//     (price-acceptance.js).
//   - Each hosted hold records a plan-rights decision verified against current
//     server-side authority at reservation and again before initial dispatch.
//   - A named ceiling (a person's own limit, or a recurring review's monthly
//     AI ceiling) is one more nested cap; lowering it never cuts existing holds.
//   - Usage that names no price-book revision, or another revision than the
//     one quoted at reservation, is never charged (#857).
//
// The full list, each with the test that holds it, is in
// docs/data-contracts/usage-ledger-invariants.md.

import { hashOf } from './pi-hash.js';
import { acceptanceProblem } from './price-acceptance.js';
import { decide } from './plan-rights.js';

export const JOB_STATES = Object.freeze(['reserved', 'dispatched', 'uncertain', 'settled', 'released', 'refunded', 'expired']);

export class PayerLedger {
  #readHostedAuthority;

  constructor({ payer_id, period, caps, policy_version, tariff_multiplier = 1n, invoice_capacity_nano }, { readHostedAuthority = () => null } = {}) {
    this.#readHostedAuthority = readHostedAuthority;
    this.payer_id = payer_id;
    this.period = period;
    this.caps = { payer: caps.payer, members: { ...(caps.members || {}) }, books: { ...(caps.books || {}) }, ceilings: { ...(caps.ceilings || {}) } };
    this.policy_version = policy_version;
    this.tariff_multiplier = BigInt(tariff_multiplier);
    this.invoice_capacity = invoice_capacity_nano ?? caps.payer;
    this.jobs = new Map();       // key -> job
    this.journal = [];           // append-only
    this.frozen = null;          // reason, when frozen
    this.authority_available = true;
    this.refunds = new Map();    // refund_id -> { key, nano }
    this.callbacks = new Map();  // callback_id -> key
    this.withdrawn = new Set();  // member ids whose recurring consent is withdrawn (#861)
    this.consentGeneration = new Map(); // withdrawal invalidates references even after a later grant
    this.plan_history = [{ policy_version, tariff_multiplier: this.tariff_multiplier, caps: this.caps }];
  }

  /**
   * Plan change (#856): new terms apply to reservations made after it. Jobs
   * already reserved keep the multiplier they were quoted at, and settled or
   * refunded usage is never repriced.
   */
  changePlan({ policy_version, tariff_multiplier, caps }) {
    if (policy_version !== undefined) this.policy_version = policy_version;
    if (tariff_multiplier !== undefined) this.tariff_multiplier = BigInt(tariff_multiplier);
    if (caps) this.caps = { payer: caps.payer ?? this.caps.payer, members: { ...this.caps.members, ...(caps.members || {}) }, books: { ...this.caps.books, ...(caps.books || {}) }, ceilings: { ...this.caps.ceilings, ...(caps.ceilings || {}) } };
    this.plan_history.push({ policy_version: this.policy_version, tariff_multiplier: this.tariff_multiplier, caps: this.caps });
    return { ok: true };
  }

  /**
   * Withdraw a member's recurring consent (#861). Holds that have not been
   * dispatched are released at once with no charge; no new reservation is
   * accepted for the member until consent is granted again. Work already
   * dispatched settles under the existing rules (permission_ok=false → no charge).
   */
  withdrawConsent(member_id, now) {
    if (!this.withdrawn.has(member_id)) this.consentGeneration.set(member_id, (this.consentGeneration.get(member_id) || 0) + 1);
    this.withdrawn.add(member_id);
    const released = [];
    for (const j of this.jobs.values()) {
      if (j.member_id !== member_id || j.state !== 'reserved') continue;
      j.state = 'released'; j.pending_dispatch = false; j.no_charge_reason = 'consent_withdrawn';
      this.post('release', j, -j.max_nano, now, { reason: 'consent_withdrawn' });
      released.push(j.job_id);
    }
    return { ok: true, released };
  }

  grantConsent(member_id) { this.withdrawn.delete(member_id); return { ok: true }; }

  /**
   * A spending ceiling the person set (#860) or a recurring review's monthly AI
   * ceiling (#861). It applies to reservations made after it; holds already
   * made are not cut, and nothing is reserved above it from then on. null removes it.
   */
  setCeiling(ceiling_id, nano) {
    if (typeof ceiling_id !== 'string' || !ceiling_id) return { ok: false, code: 'invalid_ceiling' };
    if (nano === null) { delete this.caps.ceilings[ceiling_id]; return { ok: true }; }
    let v; try { v = BigInt(nano); } catch { return { ok: false, code: 'invalid_ceiling' }; }
    if (v < 0n) return { ok: false, code: 'invalid_ceiling' };
    this.caps.ceilings[ceiling_id] = v;
    return { ok: true, ceiling_id, nano: v, used: this.ceilingUsed(ceiling_id) };
  }

  /** Spend held or captured under a ceiling. A member's personal ceiling counts all of that member's work this period, set before it or after. */
  ceilingUsed(ceiling_id) {
    if (ceiling_id.startsWith('member:')) { const m = ceiling_id.slice(7); return this.committed((j) => j.member_id === m); }
    return this.committed((j) => (j.ceiling_ids || []).includes(ceiling_id));
  }

  // ── spend accounting (from this object's own state only) ─────────────────
  committed(filter = () => true) {
    let t = 0n;
    for (const j of this.jobs.values()) {
      if (!filter(j)) continue;
      if (['reserved', 'dispatched', 'uncertain'].includes(j.state)) t += j.max_nano;
      else if (j.state === 'settled') t += j.captured_nano;
      else if (j.state === 'refunded') t += j.captured_nano - j.refunded_nano;
    }
    return t;
  }

  /** Resolve current authority independently of the caller's reservation payload. */
  hostedEntitlement({ member_id, book_id, policy_version, membership_version, plan_hash }) {
    if (!this.authority_available) return { ok: false, code: 'authority_unavailable' };
    if (this.withdrawn.has(member_id)) return { ok: false, code: 'consent_withdrawn' };
    if (policy_version !== this.policy_version) return { ok: false, code: 'stale_policy' };
    let current;
    try { current = this.#readHostedAuthority({ payer_id: this.payer_id, member_id, book_id }); }
    catch { return { ok: false, code: 'authority_unavailable' }; }
    if (!current) return { ok: false, code: 'authority_unavailable' };
    if (current.policy_version !== this.policy_version) return { ok: false, code: 'stale_policy' };
    const d = decide(current.account_kind, 'hosted_specialist_run', { phase: 'entitlement',
      flag: current.flag, hosted_opt_in: current.hosted_opt_in, authority_version: current.version,
      entitlement_scope: { payer_id: this.payer_id, member_id, book_id, policy_version, membership_version,
        plan_hash, consent_generation: this.consentGeneration.get(member_id) || 0 } });
    return d.allowed ? { ok: true, entitlement_ref: d.entitlement_ref } : { ok: false, code: d.reason };
  }

  #checkEntitlement(scope) {
    if (!scope.entitlement_ref) return { ok: false, code: 'entitlement_required' };
    const current = this.hostedEntitlement(scope);
    if (!current.ok) return current;
    return current.entitlement_ref === scope.entitlement_ref ? { ok: true } : { ok: false, code: 'stale_entitlement' };
  }

  reserve({ key, scope, now }) {
    const fp = hashOf({ member: scope.member_id, book: scope.book_id, tariff: scope.tariff_revision, max: String(scope.max_nano), plan: scope.plan_hash });
    const prior = this.jobs.get(key);
    if (prior) {
      if (prior.fingerprint !== fp) return { ok: false, code: 'idempotency_conflict' };
      if (scope.membership_version !== scope.current_membership_version) return { ok: false, code: 'stale_membership' };
      const auth = this.#checkEntitlement(scope);
      if (!auth.ok) return auth;
      if (prior.entitlement_ref !== scope.entitlement_ref) return { ok: false, code: 'stale_entitlement' };
      return { ok: true, job: prior, replay: true };
    }
    if (this.frozen) return { ok: false, code: 'frozen', reason: this.frozen };
    if (!this.authority_available) return { ok: false, code: 'authority_unavailable' };
    if (scope.policy_version !== this.policy_version) return { ok: false, code: 'stale_policy' };
    if (scope.membership_version !== scope.current_membership_version) return { ok: false, code: 'stale_membership' };
    if (this.withdrawn.has(scope.member_id)) return { ok: false, code: 'consent_withdrawn' };
    if (!(now < scope.quote_expires_at)) return { ok: false, code: 'quote_expired' };
    if (scope.period !== this.period) return { ok: false, code: 'wrong_period' };
    let max;
    try { max = BigInt(scope.max_nano); } catch { return { ok: false, code: 'invalid_max' }; }
    if (max <= 0n) return { ok: false, code: 'invalid_max' };
    const unaccepted = acceptanceProblem(scope.acceptance, scope, now);
    if (unaccepted) return { ok: false, code: unaccepted };
    const auth = this.#checkEntitlement(scope);
    if (!auth.ok) return auth;
    // Named ceilings: the scope's own (recurring) and the member's personal ceiling, when set.
    const ceiling_ids = [...new Set([scope.ceiling_id, `member:${scope.member_id}`].filter((c) => c && (c === scope.ceiling_id || this.caps.ceilings[c] !== undefined)))];
    const checks = [
      ['payer', this.caps.payer, this.committed()],
      ['invoice', this.invoice_capacity, this.committed()],
      ['member', this.caps.members[scope.member_id], this.committed((j) => j.member_id === scope.member_id)],
      ['book', this.caps.books[scope.book_id], this.committed((j) => j.book_id === scope.book_id)],
      ...ceiling_ids.map((c) => ['ceiling', this.caps.ceilings[c], this.ceilingUsed(c)]),
    ];
    for (const [name, cap, used] of checks) {
      if (cap === undefined) { if (name === 'member' || name === 'book' || name === 'ceiling') return { ok: false, code: `no_${name}_cap` }; continue; }
      if (used + max > BigInt(cap)) return { ok: false, code: `over_${name}_cap` };
    }
    // Hold, run state and pending dispatch are written together (one DO transaction).
    const job = { key, job_id: 'run_' + hashOf({ payer: this.payer_id, key }).slice(7, 27), fingerprint: fp, member_id: scope.member_id, book_id: scope.book_id,
      tariff_revision: scope.tariff_revision, rate_revision: scope.rate_revision, policy_version: scope.policy_version, max_nano: max,
      entitlement_ref: scope.entitlement_ref, plan_hash: scope.plan_hash, membership_version: scope.membership_version,
      tariff_multiplier: this.tariff_multiplier, // fixed at quote time (#856)
      ceiling_ids, acceptance_ref: scope.acceptance?.ref ?? null, acceptance_kind: scope.acceptance?.kind ?? null,
      allocations: null, state: 'reserved', pending_dispatch: true, captured_nano: 0n, refunded_nano: 0n, attempts: [], reserved_at: now };
    this.jobs.set(key, job);
    this.post('hold', job, max, now, { entitlement_ref: job.entitlement_ref });
    return { ok: true, job };
  }

  allocate(key, tasks) {
    const j = this.jobs.get(key);
    if (!j || j.state !== 'reserved') return { ok: false, code: 'not_reserved' };
    // Each fanned-out task has a positive ceiling of its own; a negative or zero
    // entry cannot offset another task above the signed maximum (#860).
    const names = new Set();
    for (const x of tasks) {
      let v; try { v = BigInt(x.max_nano); } catch { return { ok: false, code: 'invalid_allocation' }; }
      if (v <= 0n) return { ok: false, code: 'invalid_allocation' };
      if (names.has(x.task)) return { ok: false, code: 'duplicate_task' };
      names.add(x.task);
    }
    const sum = tasks.reduce((t, x) => t + BigInt(x.max_nano), 0n);
    if (sum > j.max_nano) return { ok: false, code: 'allocations_exceed_maximum' };
    j.allocations = tasks.map((t) => ({ task: t.task, max_nano: BigInt(t.max_nano) }));
    return { ok: true };
  }

  /** Inference may start only from here. */
  dispatch(key) {
    const j = this.jobs.get(key);
    if (this.frozen) return { ok: false, code: 'frozen' };
    if (!j) return { ok: false, code: 'no_reservation' };
    if (j.state === 'uncertain') return { ok: false, code: 'outcome_unknown' };
    if (j.state === 'released') return { ok: false, code: 'released', reason: j.no_charge_reason ?? null };
    if (j.state !== 'reserved' || !j.pending_dispatch) return { ok: false, code: 'already_dispatched' };
    if (!j.allocations) return { ok: false, code: 'no_allocations' };
    const auth = this.#checkEntitlement(j);
    if (!auth.ok) return auth;
    j.state = 'dispatched'; j.pending_dispatch = false;
    return { ok: true, job_id: j.job_id };
  }

  /** Cancel before dispatch: the hold is released with no charge. After dispatch, settle decides (S15, #859). */
  cancel(key, now) {
    const j = this.jobs.get(key);
    if (!j) return { ok: false, code: 'no_reservation' };
    if (j.state !== 'reserved') return { ok: false, code: `cannot_cancel_${j.state}` };
    j.state = 'released'; j.no_charge_reason = 'canceled before dispatch'; j.pending_dispatch = false;
    this.post('usage', j, 0n, now, { reason: j.no_charge_reason });
    this.post('release', j, -j.max_nano, now);
    return { ok: true, charged_nano: 0n, released_nano: j.max_nano };
  }

  /**
   * Holds past their deadline (S15, #858). Never-dispatched holds expire and
   * release. Dispatched or uncertain work past the reconciliation deadline is
   * NOT released (its cost may be real); it is listed for review and keeps
   * blocking re-execution.
   */
  expireHolds(now, { hold_ttl_ms, reconcile_deadline_ms }) {
    const expired = [], overdue = [];
    for (const j of this.jobs.values()) {
      if (j.state === 'reserved' && now - j.reserved_at > hold_ttl_ms) {
        j.state = 'expired'; j.pending_dispatch = false;
        this.post('usage', j, 0n, now, { reason: 'hold expired' });
        this.post('release', j, -j.max_nano, now);
        expired.push(j.job_id);
      } else if (['dispatched', 'uncertain'].includes(j.state) && now - j.reserved_at > reconcile_deadline_ms) {
        overdue.push(j.job_id);
      }
    }
    return { expired, overdue_for_review: overdue };
  }

  /** Crash between delivery and posting: the outcome is unknown until reconciled. */
  markUncertain(key) { const j = this.jobs.get(key); if (j && j.state === 'dispatched') j.state = 'uncertain'; return j?.state; }

  /**
   * Settle once. priced: { nano (vendor-tariff nano from usage-pricebook), complete: bool, accepted_digest|null, permission_ok, callback_id }
   */
  settle(key, priced, now) {
    const j = this.jobs.get(key);
    if (!j) return { ok: false, code: 'no_reservation' };
    if (priced.callback_id && this.callbacks.has(priced.callback_id)) {
      // A callback id belongs to one job; replaying it against another is a conflict, not a duplicate (#859).
      return this.callbacks.get(priced.callback_id) === key ? { ok: true, duplicate: true, job: j } : { ok: false, code: 'callback_conflict' };
    }
    if (!['dispatched', 'uncertain'].includes(j.state)) return { ok: false, code: `cannot_settle_${j.state}` };
    // Usage must name the price-book revision it was priced on, and it must be the one the job
    // was reserved under (#857; PR #898's rule, owner decision 2026-12-18). Otherwise the settlement
    // is refused: nothing is charged or released, the job and its hold stay open, and the callback
    // id stays free, so a correctly priced settlement can follow.
    if (priced.rate_revision == null) return { ok: false, code: 'rate_revision_missing' };
    if (priced.rate_revision !== j.rate_revision) return { ok: false, code: 'rate_revision_mismatch', expected: j.rate_revision, got: priced.rate_revision };
    // Recorded only once the job can settle, so an early callback cannot consume the id of the real one.
    if (priced.callback_id) this.callbacks.set(priced.callback_id, key);
    const charge = priced.nano === null || priced.nano === undefined ? null : BigInt(priced.nano) * j.tariff_multiplier;
    let reason = null;
    if (charge === null) reason = 'missing counters';
    else if (charge > j.max_nano) reason = 'calculation above the cap';
    else if (!priced.accepted_digest) reason = 'no accepted output';
    else if (priced.permission_ok === false) reason = 'permission lost';
    if (reason) {
      j.state = 'released'; j.no_charge_reason = reason;
      this.post('usage', j, 0n, now, { vendor_nano: priced.nano ?? null, reason, price_book_revision: priced.rate_revision ?? null, callback_id: priced.callback_id ?? null });
      this.post('release', j, -j.max_nano, now);
      return { ok: true, charged_nano: 0n, released_nano: j.max_nano, reason };
    }
    j.state = 'settled'; j.captured_nano = charge; j.accepted_digest = priced.accepted_digest;
    this.post('usage', j, 0n, now, { vendor_nano: priced.nano, price_book_revision: priced.rate_revision, callback_id: priced.callback_id ?? null });
    this.post('capture', j, charge, now);
    this.post('release', j, -(j.max_nano - charge), now);
    return { ok: true, charged_nano: charge, released_nano: j.max_nano - charge };
  }

  /** Agreed refund: one compensating entry, applied once per refund id. */
  refund(key, refund_id, nano, now) {
    const j = this.jobs.get(key);
    const amt = BigInt(nano);
    if (this.refunds.has(refund_id)) {
      // A refund id is one reversal of one job for one amount (#859).
      const r = this.refunds.get(refund_id);
      return r.key === key && r.nano === amt ? { ok: true, duplicate: true } : { ok: false, code: 'refund_id_conflict' };
    }
    if (!j || !['settled', 'refunded'].includes(j.state)) return { ok: false, code: 'not_settled' };
    if (amt <= 0n || j.refunded_nano + amt > j.captured_nano) return { ok: false, code: 'refund_exceeds_capture' };
    this.refunds.set(refund_id, { key, nano: amt });
    j.refunded_nano += amt; j.state = 'refunded';
    this.post('reversal', j, -amt, now, { refund_id });
    return { ok: true };
  }

  post(kind, j, nano, at, extra = {}) {
    this.journal.push({ seq: this.journal.length + 1, kind, job_id: j.job_id, payer_id: this.payer_id, member_id: j.member_id, book_id: j.book_id,
      policy_version: j.policy_version, rate_revision: j.rate_revision, tariff_revision: j.tariff_revision, nano, at, ...extra });
  }

  /** Journal vs job state. A difference freezes further paid dispatch. */
  reconcile() {
    const net = new Map();
    for (const e of this.journal) {
      if (!net.has(e.job_id)) net.set(e.job_id, { hold: 0n, capture: 0n, release: 0n, reversal: 0n });
      if (e.kind in net.get(e.job_id)) net.get(e.job_id)[e.kind] += e.nano;
    }
    const diffs = [];
    for (const j of this.jobs.values()) {
      const n = net.get(j.job_id) || { hold: 0n, capture: 0n, release: 0n, reversal: 0n };
      const open = ['reserved', 'dispatched', 'uncertain'].includes(j.state);
      const heldNow = n.hold + n.release - n.capture;
      if (open && (heldNow !== j.max_nano || n.capture !== 0n)) diffs.push(`${j.job_id}: open hold mismatch`);
      if (!open && heldNow !== 0n) diffs.push(`${j.job_id}: closed job still holds ${heldNow}`);
      if (n.capture !== j.captured_nano) diffs.push(`${j.job_id}: capture mismatch`);
      if (-n.reversal !== j.refunded_nano) diffs.push(`${j.job_id}: reversal mismatch`);
    }
    if (diffs.length) this.frozen = 'reconciliation difference';
    return { ok: diffs.length === 0, diffs };
  }

  // ── persistence (one Durable Object's SQLite row) and restore (S15, #859) ──
  snapshot() {
    const big = (_, v) => (typeof v === 'bigint' ? { $n: v.toString() } : v);
    return JSON.parse(JSON.stringify({
      payer_id: this.payer_id, period: this.period, caps: this.caps, policy_version: this.policy_version,
      tariff_multiplier: this.tariff_multiplier, invoice_capacity: this.invoice_capacity, frozen: this.frozen,
      authority_available: this.authority_available, withdrawn: [...this.withdrawn], consent_generation: [...this.consentGeneration], plan_history: this.plan_history,
      jobs: [...this.jobs.entries()], journal: this.journal, refunds: [...this.refunds.entries()], callbacks: [...this.callbacks.entries()],
    }, big));
  }

  /**
   * Rebuild from a snapshot. If the reporting projection (D1) holds journal
   * entries newer than the snapshot (a backup restored behind reality), they
   * are replayed so settled work, callbacks and refunds are not forgotten and
   * cannot be charged again. A projection that disagrees with the snapshot on
   * an overlapping entry freezes the scope.
   */
  static restore(snap, { projection = null, readHostedAuthority } = {}) {
    const unbig = (v) => (v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 1 && '$n' in v ? BigInt(v.$n)
      : Array.isArray(v) ? v.map(unbig) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, unbig(x)])) : v);
    const s = unbig(snap);
    const L = new PayerLedger({ payer_id: s.payer_id, period: s.period, caps: s.caps, policy_version: s.policy_version,
      tariff_multiplier: s.tariff_multiplier, invoice_capacity_nano: s.invoice_capacity }, { readHostedAuthority });
    L.caps = s.caps; L.frozen = s.frozen;
    if (s.authority_available !== undefined) L.authority_available = s.authority_available;
    L.withdrawn = new Set(s.withdrawn || []);
    L.consentGeneration = new Map(s.consent_generation || []);
    if (s.plan_history) L.plan_history = s.plan_history;
    L.jobs = new Map(s.jobs); L.journal = s.journal;
    // Older snapshots stored refund and callback ids as bare lists; they keep working but bind no job.
    const pairs = (xs) => (xs || []).map((x) => (Array.isArray(x) ? x : [x, null]));
    L.refunds = new Map(pairs(s.refunds)); L.callbacks = new Map(pairs(s.callbacks));
    if (projection) {
      const p = unbig(projection);
      for (const e of p) {
        const mine = L.journal[e.seq - 1];
        if (mine) {
          if (mine.kind !== e.kind || mine.job_id !== e.job_id || mine.nano !== e.nano
              || (mine.entitlement_ref ?? null) !== (e.entitlement_ref ?? null)) { L.frozen = 'restore disagrees with projection'; return L; }
          continue;
        }
        L.replayEntry(e);
      }
    }
    return L;
  }

  replayEntry(e) {
    const j = [...this.jobs.values()].find((x) => x.job_id === e.job_id);
    if (!j) { this.frozen = 'projection names an unknown job'; return; }
    this.journal.push(e);
    if (e.callback_id) this.callbacks.set(e.callback_id, j.key);
    if (e.kind === 'capture') { j.captured_nano = e.nano; j.state = 'settled'; j.pending_dispatch = false; }
    if (e.kind === 'usage' && e.reason) { j.state = j.state === 'reserved' && e.reason === 'hold expired' ? 'expired' : 'released'; j.no_charge_reason = e.reason; j.pending_dispatch = false; }
    if (e.kind === 'reversal') { j.refunded_nano += -e.nano; j.state = 'refunded'; if (e.refund_id) this.refunds.set(e.refund_id, { key: j.key, nano: -e.nano }); }
  }

  /** Monthly statement. Rounding happens here only, half-up to `dp` USD places. */
  statement(dp = 2) {
    let charged = 0n;
    for (const e of this.journal) if (e.kind === 'capture' || e.kind === 'reversal') charged += e.nano;
    const unit = 10n ** BigInt(9 - dp);
    const rounded = ((charged + unit / 2n) / unit);
    const s = rounded.toString().padStart(dp + 1, '0');
    return { payer_id: this.payer_id, period: this.period, exact_nano: charged, total_usd: `${s.slice(0, -dp)}.${s.slice(-dp)}` };
  }
}
