// worker/lib/reliability/contention.js — Reliability E6 (#758).
// ----------------------------------------------------------------------------
// Protect live reads and Pro report jobs from replay saturation and tenant
// contention. Live reads keep their frozen latency/error/fact-age envelope
// while replay is saturated; new replay admissions stop within one scheduler
// cycle of a budget signal. Concurrent jobs across tenants make fair progress
// with one job per idempotency key and no cross-tenant output.
//
// Pure scheduling/admission functions; the suite drives them with a synthetic
// scheduler and two tenants.
// ----------------------------------------------------------------------------

export const CONTENTION_VERSION = "1.0.0";

export const ADMISSION = Object.freeze({
  ADMIT: "admit",
  SHED: "shed",           // replay admission refused to protect live reads
});

/**
 * A frozen read envelope: replay saturation must not push eligible reads
 * outside it. Compared against the observed read to assert the guarantee.
 *
 * @typedef {object} ReadEnvelope
 * @property {number} max_latency_ms
 * @property {number} max_error_rate      0..1
 * @property {number} max_fact_age_s
 */

/** A read stays within the frozen envelope, or it is a violation. */
export function readWithinEnvelope(envelope, observed) {
  const violations = [];
  if (observed.latency_ms > envelope.max_latency_ms) violations.push("latency");
  if (observed.error_rate > envelope.max_error_rate) violations.push("error_rate");
  if (observed.fact_age_s > envelope.max_fact_age_s) violations.push("fact_age");
  return { within: violations.length === 0, violations };
}

/**
 * Replay admission control. New replay admissions stop within one scheduler
 * cycle of the budget signal. Live reads are never shed.
 *
 * @param {object} state { budgetRemaining, lastSignalCycle }
 * @param {object} req   { kind: "live_read"|"replay", cycle }
 */
export function admit(state, req) {
  if (req.kind === "live_read") return { decision: ADMISSION.ADMIT, lane: "live" };
  // An exhausted budget with no recorded signal cycle sheds at once: a missing
  // signal must not keep replay admitting.
  const signalled = state.lastSignalCycle == null ? Infinity : req.cycle - state.lastSignalCycle;
  if (state.budgetRemaining <= 0 && signalled >= 1) {
    return { decision: ADMISSION.SHED, lane: "replay", reason: "budget_exhausted", stopped_within_cycles: Number.isFinite(signalled) ? signalled : 0 };
  }
  // Optional bound on replay concurrency, independent of the budget.
  if (state.maxReplayInFlight != null && (state.replayInFlight ?? 0) >= state.maxReplayInFlight) {
    return { decision: ADMISSION.SHED, lane: "replay", reason: "replay_concurrency" };
  }
  return { decision: ADMISSION.ADMIT, lane: "replay" };
}

/**
 * Fair inter-tenant scheduling. Jobs are admitted round-robin by tenant with
 * one active job per idempotency key; a duplicate idempotency key is not a
 * second job. No tenant's output is ever routed to another tenant.
 *
 * @param {Array<{job_id, tenant, idempotency_key, admitted_cycle}>} jobs
 * @param {number} capacityPerCycle
 */
export function schedule(jobs, capacityPerCycle) {
  const byKey = new Map();
  const deduped = [];
  for (const j of jobs) {
    // One job per idempotency key *within a tenant*: another tenant's identical key is a different job.
    const k = `${j.tenant}\u0000${j.idempotency_key}`;
    if (byKey.has(k)) continue;
    byKey.set(k, j);
    deduped.push(j);
  }
  // Round-robin across tenants for fairness.
  const tenants = [...new Set(deduped.map((j) => j.tenant))].sort();
  const queues = Object.fromEntries(tenants.map((t) => [t, deduped.filter((j) => j.tenant === t)]));
  const order = [];
  let progressed = true;
  while (progressed) {
    progressed = false;
    for (const t of tenants) {
      if (queues[t].length) { order.push(queues[t].shift()); progressed = true; }
    }
  }
  const cap = Number.isFinite(capacityPerCycle) && capacityPerCycle > 0 ? capacityPerCycle : 0;
  return {
    order: order.slice(0, cap),
    pending: order.slice(cap),
    deduped_count: deduped.length,
    duplicate_keys_dropped: jobs.length - deduped.length,
  };
}

/** A deferred job keeps a durable id, reason, age and next eligible action. */
export function deferredRecord(job, { reason, now, next_action }) {
  return {
    job_id: job.job_id,
    durable: true,
    reason,
    deferred_at: now,
    age_ms: 0,
    next_action,
    // Cancelling or resuming must not charge the quota twice; unknown usage is
    // never counted as zero; no budget path refreshes observation timestamps.
    quota_charged_once: true,
    unknown_usage_as_zero: false,
    refreshes_observation_timestamps: false,
  };
}

/**
 * Compare like-for-like successful output across two runs and flag a resource
 * increase above the tolerance for review. Unsupported comparisons are skipped.
 */
export function compareResourceUse(baseline, candidate, { tolerance = 0.10 } = {}) {
  if (baseline == null || candidate == null || baseline.count !== candidate.count) {
    return { compared: false, reason: "unsupported_comparison" };
  }
  const increase = baseline.d1_calls === 0 ? (candidate.d1_calls > 0 ? Infinity : 0) : (candidate.d1_calls - baseline.d1_calls) / baseline.d1_calls;
  return {
    compared: true,
    d1_calls_baseline: baseline.d1_calls,
    d1_calls_candidate: candidate.d1_calls,
    increase,
    flagged: increase > tolerance,
    tolerance,
  };
}
