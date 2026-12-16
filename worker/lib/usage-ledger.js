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
    this.callbacks = new Set();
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
    job.reserved_at = now;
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

  /** Cancel before dispatch: the hold is released with no charge. After dispatch, settle decides. */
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
   * Holds past their deadline. Never-dispatched holds expire and release.
   * Dispatched or uncertain work past the reconciliation deadline is NOT
   * released (its cost may be real); it is listed for review and keeps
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
    if (priced.callback_id && this.callbacks.has(priced.callback_id)) return { ok: true, duplicate: true, job: j };
    if (priced.callback_id) this.callbacks.add(priced.callback_id);
    if (!['dispatched', 'uncertain'].includes(j.state)) return { ok: false, code: `cannot_settle_${j.state}` };
    const charge = priced.nano === null || priced.nano === undefined ? null : BigInt(priced.nano) * this.tariff_multiplier;
    let reason = null;
    if (charge === null) reason = 'missing counters';
    else if (charge > j.max_nano) reason = 'calculation above the cap';
    else if (!priced.accepted_digest) reason = 'no accepted output';
    else if (priced.permission_ok === false) reason = 'permission lost';
    else if (priced.rate_revision !== undefined && priced.rate_revision !== j.rate_revision) reason = 'rate revision changed';
    if (reason) {
      j.state = 'released'; j.no_charge_reason = reason;
      this.post('usage', j, 0n, now, { vendor_nano: priced.nano ?? null, reason, callback_id: priced.callback_id ?? null });
      this.post('release', j, -j.max_nano, now);
      return { ok: true, charged_nano: 0n, released_nano: j.max_nano, reason };
    }
    j.state = 'settled'; j.captured_nano = charge; j.accepted_digest = priced.accepted_digest;
    this.post('usage', j, 0n, now, { vendor_nano: priced.nano, callback_id: priced.callback_id ?? null });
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

  // ── persistence (one Durable Object's SQLite row) and restore ─────────────
  snapshot() {
    const big = (_, v) => (typeof v === 'bigint' ? { $n: v.toString() } : v);
    return JSON.parse(JSON.stringify({
      payer_id: this.payer_id, period: this.period, caps: this.caps, policy_version: this.policy_version,
      tariff_multiplier: this.tariff_multiplier, invoice_capacity: this.invoice_capacity, frozen: this.frozen,
      jobs: [...this.jobs.entries()], journal: this.journal, refunds: [...this.refunds], callbacks: [...this.callbacks],
    }, big));
  }

  /**
   * Rebuild from a snapshot. If the reporting projection (D1) holds journal
   * entries newer than the snapshot (a backup restored behind reality), they
   * are replayed so settled work, callbacks and refunds are not forgotten and
   * cannot be charged again. A projection that disagrees with the snapshot on
   * an overlapping entry freezes the scope.
   */
  static restore(snap, { projection = null } = {}) {
    const unbig = (v) => (v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 1 && '$n' in v ? BigInt(v.$n)
      : Array.isArray(v) ? v.map(unbig) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, unbig(x)])) : v);
    const s = unbig(snap);
    const L = new PayerLedger({ payer_id: s.payer_id, period: s.period, caps: s.caps, policy_version: s.policy_version,
      tariff_multiplier: s.tariff_multiplier, invoice_capacity_nano: s.invoice_capacity });
    L.caps = s.caps; L.frozen = s.frozen;
    L.jobs = new Map(s.jobs); L.journal = s.journal; L.refunds = new Set(s.refunds); L.callbacks = new Set(s.callbacks);
    if (projection) {
      const p = unbig(projection);
      for (const e of p) {
        const mine = L.journal[e.seq - 1];
        if (mine) {
          if (mine.kind !== e.kind || mine.job_id !== e.job_id || mine.nano !== e.nano) { L.frozen = 'restore disagrees with projection'; return L; }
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
    if (e.callback_id) this.callbacks.add(e.callback_id);
    if (e.kind === 'capture') { j.captured_nano = e.nano; j.state = 'settled'; j.pending_dispatch = false; }
    if (e.kind === 'usage' && e.reason) { j.state = 'released'; j.no_charge_reason = e.reason; j.pending_dispatch = false; }
    if (e.kind === 'reversal') { j.refunded_nano += -e.nano; j.state = 'refunded'; if (e.refund_id) this.refunds.add(e.refund_id); }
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
