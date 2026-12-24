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

import { canonical, hashOf } from './pi-hash.js';
import { acceptanceProblem } from './price-acceptance.js';
import { decide } from './plan-rights.js';

export const JOB_STATES = Object.freeze(['reserved', 'dispatched', 'uncertain', 'settled', 'released', 'refunded', 'expired']);
const OPEN_STATES = new Set(['reserved', 'dispatched', 'uncertain']);
const STATEMENT_KINDS = new Set(['capture', 'reversal', 'adjustment']);
const JOURNAL_SIGNS = { hold: 1, usage: 0, capture: 1, release: -1, reversal: -1, adjustment: -1 };
const encodeNano = (_, v) => typeof v === 'bigint' ? { $n: v.toString() } : v;
const comparable = (v) => canonical(JSON.parse(JSON.stringify(v, encodeNano)));

/** Retain provider evidence without persisting outputs or letting redeliveries add wholesale usage. */
function recordAttempts(attempts) {
  const unique = new Map();
  for (const a of attempts) {
    if (typeof a?.request_id !== 'string' || !a.request_id.trim() || !Number.isSafeInteger(a.attempt) || a.attempt < 1) return null;
    const key = JSON.stringify([a.request_id, a.attempt]);
    const u = a.usage;
    const hasCounts = u?.source === 'provider' && Number.isSafeInteger(u.prompt_tokens) && u.prompt_tokens >= 0
      && Number.isSafeInteger(u.completion_tokens) && u.completion_tokens >= 0;
    const receipt = { request_id: a.request_id, attempt: a.attempt, model: a.model ?? null, api_variant: a.api_variant ?? null,
      status: a.status ?? null, finish_reason: a.finish_reason ?? null, rate_revision: a.rate_revision ?? null,
      usage: hasCounts ? { prompt_tokens: u.prompt_tokens, completion_tokens: u.completion_tokens, source: 'provider' } : null,
      vendor_neurons: hasCounts && Number.isSafeInteger(a.neurons) && a.neurons >= 0 ? a.neurons : null };
    const previous = unique.get(key);
    if (previous && comparable(previous) !== comparable(receipt)) return null;
    unique.set(key, receipt);
  }
  return [...unique.values()];
}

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
      if (OPEN_STATES.has(j.state)) t += j.max_nano;
      else t += j.captured_nano - j.refunded_nano - (j.adjusted_nano ?? 0n);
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
    const fp = hashOf({ member: scope.member_id, book: scope.book_id, tariff: scope.tariff_revision, rate: scope.rate_revision,
      period: scope.period, policy: scope.policy_version, membership: scope.membership_version, ceiling: scope.ceiling_id ?? null,
      acceptance: scope.acceptance?.ref ?? null, max: String(scope.max_nano), plan: scope.plan_hash });
    const prior = this.jobs.get(key);
    if (prior) {
      // Snapshots written before the additional scope fields retain their original replay contract.
      const legacy = prior.quote_expires_at === undefined;
      if (legacy && (scope.period !== this.period || scope.rate_revision !== prior.rate_revision || scope.policy_version !== prior.policy_version)) {
        return { ok: false, code: 'idempotency_conflict' };
      }
      const expected = legacy
        ? hashOf({ member: scope.member_id, book: scope.book_id, tariff: scope.tariff_revision, max: String(scope.max_nano), plan: scope.plan_hash }) : fp;
      if (prior.fingerprint !== expected) return { ok: false, code: 'idempotency_conflict' };
      // A hold that has not started must still be authorized. Once work has started,
      // the replay only reports the job, so a withdrawn member's run can be settled.
      if (prior.state === 'reserved') {
        if (scope.membership_version !== scope.current_membership_version) return { ok: false, code: 'stale_membership' };
        const auth = this.#checkEntitlement(scope);
        if (!auth.ok) return auth;
        if (prior.entitlement_ref !== scope.entitlement_ref) return { ok: false, code: 'stale_entitlement' };
      }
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
    const unaccepted = acceptanceProblem(scope.acceptance, { ...scope, payer_id: this.payer_id }, now);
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
    if (scope.acceptance.kind === 'recurring_consent' && scope.acceptance.ceiling_nano != null
      && this.ceilingUsed(scope.ceiling_id) + max > BigInt(scope.acceptance.ceiling_nano)) return { ok: false, code: 'over_ceiling_cap' };
    // Hold, run state and pending dispatch are written together (one DO transaction).
    const job = { key, job_id: 'run_' + hashOf({ payer: this.payer_id, key }).slice(7, 27), fingerprint: fp, member_id: scope.member_id, book_id: scope.book_id,
      tariff_revision: scope.tariff_revision, rate_revision: scope.rate_revision, policy_version: scope.policy_version,
      membership_version: scope.membership_version, quote_expires_at: scope.quote_expires_at, max_nano: max,
      recurring_consent_id: scope.recurring_consent_id, recurring_period: scope.recurring_period,
      entitlement_ref: scope.entitlement_ref, plan_hash: scope.plan_hash,
      tariff_multiplier: this.tariff_multiplier, // fixed at quote time (#856)
      ceiling_ids, acceptance_ref: scope.acceptance?.ref ?? null, acceptance_kind: scope.acceptance?.kind ?? null,
      allocations: null, state: 'reserved', pending_dispatch: true, captured_nano: 0n, refunded_nano: 0n, adjusted_nano: 0n, attempts: [], reserved_at: now };
    this.jobs.set(key, job);
    this.post('hold', job, max, now, { entitlement_ref: job.entitlement_ref });
    return { ok: true, job };
  }

  allocate(key, tasks) {
    const j = this.jobs.get(key);
    if (!j || j.state !== 'reserved') return { ok: false, code: 'not_reserved' };
    if (!Array.isArray(tasks) || tasks.length === 0) return { ok: false, code: 'invalid_allocation' };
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
  dispatch(key, _now, workflow_id = null) {
    const j = this.jobs.get(key);
    if (this.frozen) return { ok: false, code: 'frozen' };
    if (!this.authority_available) return { ok: false, code: 'authority_unavailable' };
    if (!j) return { ok: false, code: 'no_reservation' };
    if (workflow_id !== null && (typeof workflow_id !== 'string' || !/^analysis-[a-zA-Z0-9_-]{1,80}$/.test(workflow_id))) return { ok: false, code: 'invalid_workflow' };
    if (workflow_id && j.workflow_id === workflow_id && ['dispatched', 'uncertain'].includes(j.state)) {
      return { ok: true, job_id: j.job_id, duplicate: true };
    }
    if (j.state === 'uncertain') return { ok: false, code: 'outcome_unknown' };
    if (j.state === 'released') return { ok: false, code: 'released', reason: j.no_charge_reason ?? null };
    if (j.state !== 'reserved' || !j.pending_dispatch) return { ok: false, code: 'already_dispatched' };
    if (!j.allocations) return { ok: false, code: 'no_allocations' };
    const auth = this.#checkEntitlement(j);
    if (!auth.ok) return auth;
    j.state = 'dispatched'; j.pending_dispatch = false;
    if (workflow_id) j.workflow_id = workflow_id;
    return { ok: true, job_id: j.job_id };
  }

  /** Commit one task's right to call AI before the binding can receive it. */
  claimAttempt(key, workflow_id, task) {
    const j = this.jobs.get(key);
    if (this.frozen || !this.authority_available) return { ok: false, code: 'authority_unavailable' };
    if (!j?.workflow_id || j.workflow_id !== workflow_id || !['dispatched', 'uncertain'].includes(j.state)) return { ok: false, code: 'not_dispatched' };
    if (!j.allocations.some((allocation) => allocation.task === task)) return { ok: false, code: 'task_not_allocated' };
    j.claimed_tasks ??= [];
    if (j.claimed_tasks.includes(task)) return { ok: false, code: 'attempt_already_claimed' };
    const auth = this.#checkEntitlement(j);
    if (!auth.ok) return auth.code === 'authority_unavailable' ? auth : { ok: false, code: 'entitlement_lost', reason: auth.code };
    j.claimed_tasks.push(task);
    return { ok: true, request_id: `${j.job_id}:${task}` };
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
        j.state = 'uncertain';
        j.reconciliation_deadline_at ??= j.reserved_at + reconcile_deadline_ms;
        overdue.push(j.job_id);
      }
    }
    return { expired, overdue_for_review: overdue };
  }

  /** Crash between delivery and posting: the outcome is unknown until reconciled. */
  markUncertain(key) { const j = this.jobs.get(key); if (j && j.state === 'dispatched') j.state = 'uncertain'; return j?.state; }

  /**
   * Settle once using the pre-tariff amount from the reserved price book.
   * Attempt receipts carry wholesale evidence independently of the capture.
   */
  settle(key, priced, now) {
    const j = this.jobs.get(key);
    if (!j) return { ok: false, code: 'no_reservation' };
    if (priced.callback_id && this.callbacks.has(priced.callback_id)) {
      // A callback id belongs to one job; replaying it against another is a conflict, not a duplicate (#859).
      return this.callbacks.get(priced.callback_id) === key
        ? { ok: true, duplicate: true, job: j, charged_nano: j.captured_nano, released_nano: j.max_nano - j.captured_nano, reason: j.no_charge_reason }
        : { ok: false, code: 'callback_conflict' };
    }
    if (!['dispatched', 'uncertain'].includes(j.state)) return { ok: false, code: `cannot_settle_${j.state}` };
    // Usage must name the price-book revision it was priced on, and it must be the one the job
    // was reserved under (#857; PR #898's rule, owner decision 2026-12-18). Otherwise the settlement
    // is refused: nothing is charged or released, the job and its hold stay open, and the callback
    // id stays free, so a correctly priced settlement can follow.
    if (priced.rate_revision == null) return { ok: false, code: 'rate_revision_missing' };
    if (priced.rate_revision !== j.rate_revision) return { ok: false, code: 'rate_revision_mismatch', expected: j.rate_revision, got: priced.rate_revision };
    const attempts = Array.isArray(priced.attempts ?? []) ? recordAttempts(priced.attempts ?? []) : null;
    if (!attempts) return { ok: false, code: 'invalid_attempt_evidence' };
    if (j.claimed_tasks?.length) {
      const absent = priced.uncompleted_tasks ?? [];
      if (!Array.isArray(absent) || absent.some((task) => !j.claimed_tasks.includes(task))) return { ok: false, code: 'invalid_attempt_evidence' };
      const pending_tasks = j.claimed_tasks.filter((task) => !absent.includes(task) && !attempts.some((attempt) =>
        attempt.request_id === `${j.job_id}:${task}` && attempt.attempt === 1 && attempt.rate_revision === j.rate_revision
        && ['complete', 'truncated', 'missing_usage', 'rejected', 'canceled', 'cached'].includes(attempt.status)));
      if (pending_tasks.length) return { ok: false, code: 'reconciliation_required', pending_tasks };
    }
    let charge = null;
    try {
      if (priced.nano != null) charge = BigInt(priced.nano) * j.tariff_multiplier;
    } catch { return { ok: false, code: 'invalid_usage_amount' }; }
    if (charge !== null && charge < 0n) return { ok: false, code: 'invalid_usage_amount' };
    // Only a valid settlement can consume its callback id.
    if (priced.callback_id) this.callbacks.set(priced.callback_id, key);
    let reason = null;
    if (priced.permission_ok === false) reason = 'permission lost';
    else if (priced.delivered === false) reason = 'output not delivered';
    else if (charge === null || (charge > 0n && priced.attempts != null && !attempts.some((a) => a.usage && ['complete', 'truncated'].includes(a.status)))) reason = 'missing counters';
    else if (charge > j.max_nano) reason = 'calculation above the cap';
    else if (typeof priced.accepted_digest !== 'string' || !priced.accepted_digest.trim()) reason = 'no accepted output';
    j.attempts = attempts;
    j.settlement_outcome = reason ? 'failed' : priced.partial === true ? 'partial' : 'complete';
    const usage = { price_book_revision: priced.rate_revision, callback_id: priced.callback_id ?? null, attempts,
      rated_nano_before_tariff: priced.nano == null ? null : BigInt(priced.nano), accepted_digest: reason ? null : priced.accepted_digest,
      outcome: j.settlement_outcome };
    // Preserve the historical field for callers that still send a single aggregate.
    if (priced.attempts == null) usage.vendor_nano = priced.nano ?? null;
    this.post('usage', j, 0n, now, { ...usage, reason });
    if (reason) {
      j.state = 'released'; j.no_charge_reason = reason;
      this.post('release', j, -j.max_nano, now);
      return { ok: true, charged_nano: 0n, released_nano: j.max_nano, reason };
    }
    j.state = 'settled'; j.captured_nano = charge; j.accepted_digest = priced.accepted_digest;
    this.post('capture', j, charge, now, { callback_id: priced.callback_id ?? null, accepted_digest: priced.accepted_digest });
    this.post('release', j, -(j.max_nano - charge), now);
    return { ok: true, charged_nano: charge, released_nano: j.max_nano - charge };
  }

  /** Agreed refund: one compensating entry, applied once per refund id. */
  refund(key, refund_id, nano, now) {
    return this.compensate(key, refund_id, nano, now, 'reversal');
  }

  /** Record an approved downward correction to a posted charge. */
  adjust(key, adjustment_id, nano, now, reason) {
    if (typeof reason !== 'string' || !reason.trim()) return { ok: false, code: 'adjustment_reason_required' };
    return this.compensate(key, adjustment_id, nano, now, 'adjustment', reason);
  }

  compensate(key, id, nano, now, kind, reason) {
    const j = this.jobs.get(key);
    const prefix = kind === 'adjustment' ? 'adjustment' : 'refund';
    let amt;
    try { amt = BigInt(nano); } catch { return { ok: false, code: 'invalid_credit_amount' }; }
    if (typeof id !== 'string' || !id.trim()) return { ok: false, code: `invalid_${prefix}_id` };
    if (this.refunds.has(id)) {
      const r = this.refunds.get(id);
      const same = r?.key === key && r.nano === amt && (r.kind ?? 'reversal') === kind && r.reason === reason;
      return same ? { ok: true, duplicate: true } : { ok: false, code: `${prefix}_id_conflict` };
    }
    if (!j || !['settled', 'refunded'].includes(j.state)) return { ok: false, code: 'not_settled' };
    if (amt <= 0n || j.refunded_nano + (j.adjusted_nano ?? 0n) + amt > j.captured_nano) return { ok: false, code: `${prefix}_exceeds_capture` };
    this.refunds.set(id, { key, nano: amt, kind, reason });
    if (kind === 'adjustment') {
      j.adjusted_nano = (j.adjusted_nano ?? 0n) + amt;
      this.post(kind, j, -amt, now, { adjustment_id: id, reason });
    } else {
      j.refunded_nano += amt;
      j.state = 'refunded';
      this.post(kind, j, -amt, now, { refund_id: id });
    }
    return { ok: true };
  }

  post(kind, j, nano, at, extra = {}) {
    this.journal.push({ seq: this.journal.length + 1, kind, job_id: j.job_id, payer_id: this.payer_id, period: this.period, member_id: j.member_id, book_id: j.book_id,
      policy_version: j.policy_version, rate_revision: j.rate_revision, tariff_revision: j.tariff_revision, nano, at, ...extra });
  }

  /** Journal vs job state. A difference freezes further paid dispatch. */
  reconcile() {
    const diffs = [];
    const jobs = new Map([...this.jobs.values()].map((job) => [job.job_id, job]));
    const net = new Map();
    const callbacks = new Set();
    const credits = new Set();
    for (const [i, e] of this.journal.entries()) {
      const j = jobs.get(e.job_id);
      const sign = Object.hasOwn(JOURNAL_SIGNS, e.kind) ? JOURNAL_SIGNS[e.kind] : null;
      if (e.seq !== i + 1 || !j || !this.entryMatchesJob(e, j) || sign === null || typeof e.nano !== 'bigint'
        || (sign === 0 && e.nano !== 0n) || (sign > 0 && e.nano < 0n) || (sign < 0 && e.nano > 0n)) {
        diffs.push(`journal row ${i + 1}: invalid identity, sequence or amount`);
        continue;
      }
      if (!net.has(e.job_id)) net.set(e.job_id, { hold: 0n, capture: 0n, release: 0n, reversal: 0n, adjustment: 0n, counts: {} });
      const n = net.get(e.job_id);
      n[e.kind] = (n[e.kind] ?? 0n) + e.nano;
      n.counts[e.kind] = (n.counts[e.kind] ?? 0) + 1;
      if (e.kind === 'usage') {
        n.usageDigest = e.accepted_digest;
        n.attempts = e.attempts;
        if (e.callback_id) {
          const key = this.callbacks.get(e.callback_id);
          if (callbacks.has(e.callback_id) || (key !== null && key !== j.key)) diffs.push(`${j.job_id}: callback mismatch`);
          callbacks.add(e.callback_id);
        }
      }
      if (e.kind === 'capture') {
        n.captureDigest = e.accepted_digest;
        n.requiresDigest = e.period !== undefined;
      }
      const creditId = e.adjustment_id ?? e.refund_id;
      if (creditId) {
        const credit = this.refunds.get(creditId);
        if (credits.has(creditId) || (credit && (credit.key !== j.key || credit.nano !== -e.nano)) || !this.refunds.has(creditId)) diffs.push(`${j.job_id}: credit mismatch`);
        credits.add(creditId);
      }
    }
    let held_nano = 0n, statement_nano = 0n;
    for (const j of this.jobs.values()) {
      const n = net.get(j.job_id) ?? { hold: 0n, capture: 0n, release: 0n, reversal: 0n, adjustment: 0n, counts: {} };
      const open = OPEN_STATES.has(j.state);
      const heldNow = n.hold + n.release - n.capture;
      held_nano += heldNow;
      statement_nano += n.capture + n.reversal + n.adjustment;
      if (n.hold !== j.max_nano || n.counts.hold !== 1 || (n.counts.release ?? 0) > 1 || (n.counts.capture ?? 0) > 1 || (n.counts.usage ?? 0) > 1) {
        diffs.push(`${j.job_id}: invalid hold or repeated posting`);
      }
      if (open && (heldNow !== j.max_nano || n.counts.capture || n.counts.usage || n.counts.release)) diffs.push(`${j.job_id}: open hold mismatch`);
      if (!open && (heldNow !== 0n || n.counts.release !== 1)) diffs.push(`${j.job_id}: release mismatch`);
      if (['settled', 'refunded'].includes(j.state) && n.counts.capture !== 1) diffs.push(`${j.job_id}: missing capture`);
      if (n.capture !== j.captured_nano || n.capture > j.max_nano) diffs.push(`${j.job_id}: capture mismatch`);
      if (-n.reversal !== j.refunded_nano) diffs.push(`${j.job_id}: reversal mismatch`);
      if (-n.adjustment !== (j.adjusted_nano ?? 0n) || n.capture + n.reversal + n.adjustment < 0n) diffs.push(`${j.job_id}: adjustment or net credit mismatch`);
      if (n.counts.capture && (!j.accepted_digest || (n.requiresDigest && n.usageDigest !== j.accepted_digest)
        || ((n.requiresDigest || n.captureDigest !== undefined) && n.captureDigest !== j.accepted_digest)
        || (n.usageDigest !== undefined && n.usageDigest !== j.accepted_digest))) diffs.push(`${j.job_id}: accepted output digest mismatch`);
      if (n.attempts && comparable(n.attempts) !== comparable(j.attempts ?? [])) diffs.push(`${j.job_id}: attempt evidence mismatch`);
    }
    const committed_nano = held_nano + statement_nano;
    if (committed_nano !== this.committed() || statement_nano !== this.statementNano()) diffs.push('payer limits or statement mismatch');
    if (diffs.length) this.frozen ??= 'reconciliation difference';
    return { ok: diffs.length === 0, diffs, balances: { held_nano, statement_nano, committed_nano,
      payer_remaining_nano: this.caps.payer == null ? null : BigInt(this.caps.payer) - committed_nano,
      invoice_remaining_nano: this.invoice_capacity == null ? null : BigInt(this.invoice_capacity) - committed_nano } };
  }

  entryMatchesJob(e, j) {
    return e.payer_id === this.payer_id && (e.period === undefined || e.period === this.period)
      && ['book_id', 'member_id', 'policy_version', 'tariff_revision', 'rate_revision'].every((field) => e[field] === j[field]);
  }

  // ── persistence (one Durable Object's SQLite row) and restore (S15, #859) ──
  snapshot() {
    return JSON.parse(JSON.stringify({
      payer_id: this.payer_id, period: this.period, caps: this.caps, policy_version: this.policy_version,
      tariff_multiplier: this.tariff_multiplier, invoice_capacity: this.invoice_capacity, frozen: this.frozen,
      authority_available: this.authority_available, withdrawn: [...this.withdrawn], consent_generation: [...this.consentGeneration], plan_history: this.plan_history,
      jobs: [...this.jobs.entries()], journal: this.journal, refunds: [...this.refunds.entries()], callbacks: [...this.callbacks.entries()],
    }, encodeNano));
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
    if (projection == null) return L;
    const freeze = () => { L.frozen = 'restore disagrees with projection'; return L; };
    try {
      const p = unbig(projection);
      if (!Array.isArray(p)) return freeze();
      const restored = PayerLedger.restore(snap, { readHostedAuthority });
      let priorSeq = null;
      for (const e of p) {
        if (!Number.isSafeInteger(e?.seq) || e.seq < 1 || (priorSeq !== null && e.seq !== priorSeq + 1)) return freeze();
        priorSeq = e.seq;
        const mine = restored.journal[e.seq - 1];
        if (mine) {
          if (comparable(mine) !== comparable(e)) return freeze();
        } else if (e.seq !== restored.journal.length + 1 || !restored.replayEntry(e)) return freeze();
      }
      return restored.reconcile().ok ? restored : freeze();
    } catch { return freeze(); }
  }

  replayEntry(e) {
    const j = [...this.jobs.values()].find((x) => x.job_id === e.job_id);
    if (!j || !this.entryMatchesJob(e, j) || typeof e.nano !== 'bigint' || e.kind === 'hold') return false;
    this.journal.push(e);
    if (e.kind === 'usage') {
      if (e.callback_id) this.callbacks.set(e.callback_id, j.key);
      if (e.attempts) j.attempts = e.attempts;
      if (e.outcome) j.settlement_outcome = e.outcome;
      if (e.reason) {
        j.state = j.state === 'reserved' && e.reason === 'hold expired' ? 'expired' : 'released';
        j.no_charge_reason = e.reason;
        j.pending_dispatch = false;
      }
    }
    if (e.kind === 'capture') {
      j.captured_nano = e.nano; j.accepted_digest = e.accepted_digest; j.state = 'settled'; j.pending_dispatch = false;
    }
    if (e.kind === 'reversal' || e.kind === 'adjustment') {
      const id = e.refund_id ?? e.adjustment_id;
      if (!id || this.refunds.has(id)) return false;
      this.refunds.set(id, { key: j.key, nano: -e.nano, kind: e.kind, reason: e.reason });
      if (e.kind === 'reversal') { j.refunded_nano += -e.nano; j.state = 'refunded'; }
      else j.adjusted_nano = (j.adjusted_nano ?? 0n) - e.nano;
    }
    if (e.kind === 'release' && j.state === 'reserved' && e.reason === 'consent_withdrawn') {
      j.state = 'released'; j.no_charge_reason = e.reason; j.pending_dispatch = false;
    }
    return true;
  }

  statementNano() {
    return this.journal.reduce((total, e) => STATEMENT_KINDS.has(e.kind) && typeof e.nano === 'bigint' ? total + e.nano : total, 0n);
  }

  /** Monthly statement. Rounding happens here only, half-up to `dp` USD places. */
  statement(dp = 2) {
    const charged = this.statementNano();
    const unit = 10n ** BigInt(9 - dp);
    const rounded = ((charged + unit / 2n) / unit);
    const s = rounded.toString().padStart(dp + 1, '0');
    return { payer_id: this.payer_id, period: this.period, exact_nano: charged, total_usd: `${s.slice(0, -dp)}.${s.slice(-dp)}` };
  }
}
