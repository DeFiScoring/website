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

import { hashOf } from './pi-hash.js';

export const JOB_STATES = Object.freeze(['reserved', 'dispatched', 'uncertain', 'settled', 'released', 'refunded', 'expired']);

export class PayerLedger {
  constructor({ payer_id, period, caps, policy_version, tariff_multiplier = 1n, invoice_capacity_nano }) {
    this.payer_id = payer_id;
    this.period = period;
    this.caps = { payer: caps.payer, members: { ...(caps.members || {}) }, books: { ...(caps.books || {}) } };
    this.policy_version = policy_version;
    this.tariff_multiplier = BigInt(tariff_multiplier);
    this.invoice_capacity = invoice_capacity_nano ?? caps.payer;
    this.jobs = new Map();       // key -> job
    this.journal = [];           // append-only
    this.frozen = null;          // reason, when frozen
    this.authority_available = true;
    this.refunds = new Set();
    this.callbacks = new Map(); // callback_id -> job key, recorded only once the job reaches a terminal outcome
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

  reserve({ key, scope, now }) {
    const fp = hashOf({ member: scope.member_id, book: scope.book_id, tariff: scope.tariff_revision, max: String(scope.max_nano), plan: scope.plan_hash });
    const prior = this.jobs.get(key);
    if (prior) return prior.fingerprint === fp ? { ok: true, job: prior, replay: true } : { ok: false, code: 'idempotency_conflict' };
    if (this.frozen) return { ok: false, code: 'frozen', reason: this.frozen };
    if (!this.authority_available) return { ok: false, code: 'authority_unavailable' };
    if (scope.policy_version !== this.policy_version) return { ok: false, code: 'stale_policy' };
    if (scope.membership_version !== scope.current_membership_version) return { ok: false, code: 'stale_membership' };
    if (scope.permission !== true) return { ok: false, code: 'permission_denied' };
    if (!(now < scope.quote_expires_at)) return { ok: false, code: 'quote_expired' };
    if (scope.period !== this.period) return { ok: false, code: 'wrong_period' };
    const max = BigInt(scope.max_nano);
    if (max <= 0n) return { ok: false, code: 'invalid_max' };
    const checks = [
      ['payer', this.caps.payer, this.committed()],
      ['invoice', this.invoice_capacity, this.committed()],
      ['member', this.caps.members[scope.member_id], this.committed((j) => j.member_id === scope.member_id)],
      ['book', this.caps.books[scope.book_id], this.committed((j) => j.book_id === scope.book_id)],
    ];
    for (const [name, cap, used] of checks) {
      if (cap === undefined) { if (name === 'member' || name === 'book') return { ok: false, code: `no_${name}_cap` }; continue; }
      if (used + max > BigInt(cap)) return { ok: false, code: `over_${name}_cap` };
    }
    // Hold, run state and pending dispatch are written together (one DO transaction).
    const job = { key, job_id: 'run_' + hashOf({ payer: this.payer_id, key }).slice(7, 27), fingerprint: fp, member_id: scope.member_id, book_id: scope.book_id,
      tariff_revision: scope.tariff_revision, rate_revision: scope.rate_revision, policy_version: scope.policy_version, max_nano: max,
      allocations: null, state: 'reserved', pending_dispatch: true, captured_nano: 0n, refunded_nano: 0n, attempts: [] };
    this.jobs.set(key, job);
    this.post('hold', job, max, now);
    return { ok: true, job };
  }

  allocate(key, tasks) {
    const j = this.jobs.get(key);
    if (!j || j.state !== 'reserved') return { ok: false, code: 'not_reserved' };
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
    if (j.state !== 'reserved' || !j.pending_dispatch) return { ok: false, code: 'already_dispatched' };
    if (!j.allocations) return { ok: false, code: 'no_allocations' };
    j.state = 'dispatched'; j.pending_dispatch = false;
    return { ok: true, job_id: j.job_id };
  }

  /** Crash between delivery and posting: the outcome is unknown until reconciled. */
  markUncertain(key) { const j = this.jobs.get(key); if (j && j.state === 'dispatched') j.state = 'uncertain'; return j?.state; }

  /**
   * Settle once. priced: { nano (vendor-tariff nano from usage-pricebook), rate_revision (the price book
   * that produced nano, e.g. priceRun().rate_revision), complete: bool, accepted_digest|null, permission_ok, callback_id }
   * Usage priced on a book other than the one the job reserved under is refused: the job stays open and
   * the callback id stays free, so a correctly priced settlement can follow.
   */
  settle(key, priced, now) {
    const j = this.jobs.get(key);
    if (!j) return { ok: false, code: 'no_reservation' };
    // A callback id counts as consumed only after it settled or released this
    // job. A refused callback (e.g. one that arrives before dispatch) leaves the
    // id free, so the provider's redelivery is processed rather than swallowed
    // as a duplicate. An id already used by another job is refused.
    const cb = priced.callback_id;
    if (cb && this.callbacks.has(cb)) {
      return this.callbacks.get(cb) === key ? { ok: true, duplicate: true, job: j } : { ok: false, code: 'callback_conflict' };
    }
    if (!['dispatched', 'uncertain'].includes(j.state)) return { ok: false, code: `cannot_settle_${j.state}` };
    if (priced.rate_revision == null) return { ok: false, code: 'rate_revision_missing' };
    if (priced.rate_revision !== j.rate_revision) return { ok: false, code: 'rate_revision_mismatch', expected: j.rate_revision, got: priced.rate_revision };
    const charge = priced.nano === null || priced.nano === undefined ? null : BigInt(priced.nano) * this.tariff_multiplier;
    let reason = null;
    if (charge === null) reason = 'missing counters';
    else if (charge > j.max_nano) reason = 'calculation above the cap';
    else if (!priced.accepted_digest) reason = 'no accepted output';
    else if (priced.permission_ok === false) reason = 'permission lost';
    if (reason) {
      j.state = 'released'; j.no_charge_reason = reason;
      if (cb) this.callbacks.set(cb, key);
      this.post('usage', j, 0n, now, { vendor_nano: priced.nano ?? null, reason });
      this.post('release', j, -j.max_nano, now);
      return { ok: true, charged_nano: 0n, released_nano: j.max_nano, reason };
    }
    j.state = 'settled'; j.captured_nano = charge; j.accepted_digest = priced.accepted_digest;
    if (cb) this.callbacks.set(cb, key);
    this.post('usage', j, 0n, now, { vendor_nano: priced.nano });
    this.post('capture', j, charge, now);
    this.post('release', j, -(j.max_nano - charge), now);
    return { ok: true, charged_nano: charge, released_nano: j.max_nano - charge };
  }

  /** Agreed refund: one compensating entry, applied once per refund id. */
  refund(key, refund_id, nano, now) {
    const j = this.jobs.get(key);
    if (!j || !['settled', 'refunded'].includes(j.state)) return { ok: false, code: 'not_settled' };
    if (this.refunds.has(refund_id)) return { ok: true, duplicate: true };
    const amt = BigInt(nano);
    if (amt <= 0n || j.refunded_nano + amt > j.captured_nano) return { ok: false, code: 'refund_exceeds_capture' };
    this.refunds.add(refund_id);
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
