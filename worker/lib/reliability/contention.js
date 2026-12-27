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

export const CONTENTION_VERSION = "1.1.0";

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

/**
 * A deferred job keeps a durable id, reason, age and next eligible action.
 * `age_ms` is computed from the clock, never stored as 0. The record is a
 * frozen copy: deferral never touches the job's frozen inputs or the
 * observation timestamps those inputs carry.
 */
export function deferredRecord(job, { reason, now, next_action, deferred_at = now }) {
  const t0 = Date.parse(deferred_at), t1 = Date.parse(now);
  const age_ms = Number.isFinite(t0) && Number.isFinite(t1) ? Math.max(0, t1 - t0) : null;
  return Object.freeze({
    job_id: job.job_id,
    durable: typeof job.job_id === "string" && job.job_id.length > 0,
    reason,
    deferred_at,
    age_ms,
    next_action,
  });
}

/**
 * Durable deferral and quota ledger for the synthetic scheduler (#758 c3).
 * - `defer` / `cancel` / `resume` keep one record per job id with its history.
 * - `charge` is idempotent per job id: cancelling and resuming, or a resumed
 *   job finishing, never charges the quota a second time.
 * - `meter` records usage; `null`/`undefined` is unknown and stays unknown:
 *   `usage()` returns `total: null` while any reading is unknown.
 * - Frozen inputs are kept by reference to a deep-frozen copy; `resume`
 *   returns them unchanged and asks the permission check again before
 *   delivery.
 */
export function makeDeferralLedger({ quota }) {
  const records = new Map();
  const charged = new Set();
  const readings = [];
  let used = 0;
  const deepFreeze = (o) => {
    if (o && typeof o === "object" && !Object.isFrozen(o)) { Object.freeze(o); for (const v of Object.values(o)) deepFreeze(v); }
    return o;
  };
  return {
    defer(job, { reason, now, next_action }) {
      const prev = records.get(job.job_id);
      const frozen_inputs = prev ? prev.frozen_inputs : deepFreeze(structuredClone(job.frozen_inputs ?? null));
      const deferred_at = prev && prev.state === "deferred" ? prev.deferred_at : now;
      const rec = { ...deferredRecord(job, { reason, now, next_action, deferred_at }), tenant: job.tenant, state: "deferred", frozen_inputs, history: [...(prev?.history ?? []), { at: now, event: "deferred", reason }] };
      records.set(job.job_id, rec);
      return rec;
    },
    get(job_id, now) {
      const r = records.get(job_id);
      if (!r) return null;
      return now ? { ...r, age_ms: deferredRecord(r, { reason: r.reason, now, next_action: r.next_action, deferred_at: r.deferred_at }).age_ms } : r;
    },
    cancel(job_id, now) {
      const r = records.get(job_id);
      if (!r) return { ok: false, reason: "unknown_job" };
      records.set(job_id, { ...r, state: "cancelled", history: [...r.history, { at: now, event: "cancelled" }] });
      return { ok: true };
    },
    /** Resume: same frozen inputs; delivery only if permission still holds. */
    resume(job_id, { now, permitted }) {
      const r = records.get(job_id);
      if (!r) return { ok: false, reason: "unknown_job" };
      if (r.state === "cancelled") return { ok: false, reason: "cancelled" };
      const allowed = typeof permitted === "function" ? permitted(r) === true : false;
      records.set(job_id, { ...r, state: allowed ? "resumed" : "deferred", history: [...r.history, { at: now, event: allowed ? "resumed" : "permission_denied" }] });
      if (!allowed) return { ok: false, reason: "permission_denied", frozen_inputs: r.frozen_inputs };
      return { ok: true, frozen_inputs: r.frozen_inputs };
    },
    charge(job_id, units = 1) {
      if (charged.has(job_id)) return { charged: false, reason: "already_charged", used, quota };
      if (used + units > quota) return { charged: false, reason: "quota_exhausted", used, quota };
      charged.add(job_id); used += units;
      return { charged: true, used, quota };
    },
    meter(job_id, resource, value) {
      readings.push({ job_id, resource, value: value == null || !Number.isFinite(value) ? null : value });
    },
    usage(resource) {
      const rs = readings.filter((r) => r.resource === resource);
      const unknown = rs.filter((r) => r.value === null).length;
      const known = rs.reduce((a, r) => a + (r.value ?? 0), 0);
      return { resource, readings: rs.length, unknown, known_sum: known, total: unknown ? null : known };
    },
    quota: () => ({ used, quota }),
  };
}

/** Delivery refuses any output that is not the job's own tenant's. */
export function deliver(job, output) {
  if (!output || output.tenant !== job.tenant) return { delivered: false, reason: "cross_tenant_output" };
  return { delivered: true };
}

export const RESOURCE_METRICS = Object.freeze(["d1_calls", "statements", "rows_read", "rows_written", "cpu_ms", "object_ops", "retries"]);

/**
 * Compare like-for-like successful output across two runs, per resource, and
 * flag any increase above the tolerance for review. A comparison needs the
 * same successful, evidence-complete output count; a metric missing or
 * unknown on either side is skipped with a reason, never treated as 0.
 */
export function compareResourceUse(baseline, candidate, { tolerance = 0.10, metrics = RESOURCE_METRICS } = {}) {
  if (baseline == null || candidate == null || baseline.count !== candidate.count) {
    return { compared: false, reason: "unsupported_comparison", tolerance };
  }
  const per = {};
  const skipped = [];
  for (const m of metrics) {
    const b = baseline[m], c = candidate[m];
    if (!Number.isFinite(b) || !Number.isFinite(c)) { skipped.push({ metric: m, reason: "metric_unmeasured" }); continue; }
    const increase = b === 0 ? (c > 0 ? Infinity : 0) : (c - b) / b;
    per[m] = { baseline: b, candidate: c, increase, flagged: increase > tolerance };
  }
  const flaggedMetrics = Object.keys(per).filter((m) => per[m].flagged);
  const d1 = per.d1_calls;
  return {
    compared: Object.keys(per).length > 0,
    reason: Object.keys(per).length ? undefined : "unsupported_comparison",
    tolerance,
    metrics: per,
    skipped,
    flagged: flaggedMetrics.length > 0,
    flagged_metrics: flaggedMetrics,
    // Kept for callers of 1.0.0.
    d1_calls_baseline: d1?.baseline, d1_calls_candidate: d1?.candidate, increase: d1?.increase,
  };
}

/** Lanes, in priority order (#758 scope). */
export const LANES = Object.freeze(["current_read", "urgent_monitoring", "pro_report", "replay"]);

/**
 * A reversible lane policy. `limits` are measured fixture limits per
 * resource per cycle; a `null` limit is an unmeasured billing component.
 */
export const DEFAULT_POLICY = Object.freeze({
  version: "contention-policy/1",
  lanes: Object.freeze({
    current_read:      Object.freeze({ max_concurrency: 8, reserved: 4, per_tenant: 4, deferrable: false }),
    urgent_monitoring: Object.freeze({ max_concurrency: 2, reserved: 1, per_tenant: 2, deferrable: false }),
    pro_report:        Object.freeze({ max_concurrency: 2, reserved: 1, per_tenant: 1, deferrable: true }),
    replay:            Object.freeze({ max_concurrency: 4, reserved: 0, per_tenant: 4, deferrable: true }),
  }),
  capacity: 12,
  cooldown_cycles: 2,
  max_retries_per_cycle: 2,
  limits: Object.freeze({ d1_calls: 600, cpu_ms: 3000, rows_read: 20000, object_ops: 200, egress_bytes: null }),
  cost: Object.freeze({ d1_calls: 3, cpu_ms: 10, rows_read: 40, object_ops: 0 }),
});

/** Apply a policy patch; returns { policy, revert } where revert() gives the original back. */
export function applyPolicy(base, patch) {
  const next = structuredClone(base);
  for (const [k, v] of Object.entries(patch ?? {})) {
    if (k === "lanes") for (const [lane, lp] of Object.entries(v)) next.lanes[lane] = { ...next.lanes[lane], ...lp };
    else next[k] = v;
  }
  const original = structuredClone(base);
  return { policy: next, revert: () => structuredClone(original) };
}

/**
 * Synthetic scheduler for the isolated driver. Scenarios: normal, burst,
 * partial_outage, exhausted_budget, delayed_meter. Each cycle:
 *   1. arrivals join their lane queue (one entry per idempotency key);
 *   2. lanes are served in priority order, each up to its concurrency, the
 *      per-tenant cap and the capacity left after other lanes' reservations;
 *   3. replay is shed once the budget signal is one cycle old, and stays shed
 *      for `cooldown_cycles` after the signal clears;
 *   4. failed work retries with at most `max_retries_per_cycle` per lane, so a
 *      recovering meter never produces a retry surge.
 * Returns per-lane traces, the oldest wait per lane, the retries per cycle,
 * the first limiting resource and the unmeasured billing components.
 */
export function simulate({ policy = DEFAULT_POLICY, cycles, arrivals, budget = Infinity, outage = () => false, meterDelay = 0 }) {
  const queues = Object.fromEntries(LANES.map((l) => [l, []]));
  const seen = new Set();
  const traces = [];
  const usedTotals = Object.fromEntries(Object.keys(policy.limits).map((r) => [r, 0]));
  const firstHit = {};
  const meterLog = [];
  let budgetLeft = budget;
  let signalCycle = null;
  let clearedCycle = null;
  const oldest = Object.fromEntries(LANES.map((l) => [l, 0]));
  for (let cycle = 0; cycle < cycles; cycle++) {
    for (const a of arrivals(cycle) ?? []) {
      const key = `${a.tenant}\u0000${a.idempotency_key ?? a.job_id}`;   // per tenant, as in schedule()
      if (seen.has(key)) continue;
      seen.add(key);
      queues[a.lane].push({ ...a, arrived: cycle, attempts: 0 });
    }
    // The meter is observed `meterDelay` cycles late.
    const observed = meterLog.filter((m) => m.cycle <= cycle - meterDelay).reduce((s, m) => s + m.units, 0);
    const budgetSeen = budget - observed;
    if (budgetSeen <= 0 && signalCycle === null) signalCycle = cycle;
    if (budgetSeen > 0 && signalCycle !== null) { signalCycle = null; clearedCycle = cycle; }
    const inCooldown = clearedCycle !== null && cycle - clearedCycle < policy.cooldown_cycles;
    const reservedOthers = (lane) => LANES.filter((l) => l !== lane).reduce((s, l) => s + Math.min(policy.lanes[l].reserved, queues[l].length), 0);
    let capacityLeft = policy.capacity;
    const row = { cycle, served: {}, shed: {}, retries: {}, failed: {} };
    for (const lane of LANES) {
      const lp = policy.lanes[lane];
      row.served[lane] = 0; row.retries[lane] = 0; row.failed[lane] = 0; row.shed[lane] = 0;
      if (lane === "replay" && ((signalCycle !== null && cycle - signalCycle >= 1) || inCooldown)) { row.shed[lane] = queues[lane].length; continue; }
      const room = Math.min(lp.max_concurrency, Math.max(0, capacityLeft - (lane === "current_read" ? 0 : reservedOthers(lane))));
      const perTenant = {};
      const keep = [];
      let retriesThisCycle = 0;
      for (const job of queues[lane]) {
        const t = job.tenant;
        const isRetry = job.attempts > 0;
        if (row.served[lane] >= room || (perTenant[t] ?? 0) >= lp.per_tenant || (isRetry && retriesThisCycle >= policy.max_retries_per_cycle)) { keep.push(job); continue; }
        perTenant[t] = (perTenant[t] ?? 0) + 1;
        row.served[lane]++; capacityLeft--;
        if (isRetry) retriesThisCycle++;
        for (const [r, c] of Object.entries(policy.cost)) {
          usedTotals[r] += c;
          if (policy.limits[r] != null && usedTotals[r] >= policy.limits[r] && firstHit[r] === undefined) firstHit[r] = cycle;
        }
        meterLog.push({ cycle, units: 1 });
        budgetLeft -= 1;
        if (outage(cycle, job)) { row.failed[lane]++; keep.push({ ...job, attempts: job.attempts + 1 }); }
      }
      row.retries[lane] = retriesThisCycle;
      queues[lane] = keep;
    }
    for (const lane of LANES) oldest[lane] = Math.max(oldest[lane], ...queues[lane].map((j) => cycle - j.arrived), 0);
    row.queued = Object.fromEntries(LANES.map((l) => [l, queues[l].length]));
    traces.push(row);
  }
  const hits = Object.entries(firstHit).sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]));
  return {
    policy_version: policy.version,
    traces,
    oldest_wait_cycles: oldest,
    first_limiting_resource: hits.length ? hits[0][0] : null,
    unmeasured_billing_components: Object.keys(policy.limits).filter((r) => policy.limits[r] == null).sort(),
    budget_left_actual: budgetLeft,
    max_retries_in_a_cycle: Math.max(0, ...traces.flatMap((t) => Object.values(t.retries))),
  };
}
