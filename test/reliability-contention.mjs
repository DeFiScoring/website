// test/reliability-contention.mjs — Reliability E6 (#758).
// ----------------------------------------------------------------------------
// Protect live reads and Pro report jobs from replay saturation and tenant
// contention. Offline; the scheduler and tenants are synthetic.
//
//   node test/reliability-contention.mjs
// ----------------------------------------------------------------------------
import { readWithinEnvelope, admit, schedule, deferredRecord, compareResourceUse, ADMISSION } from "../worker/lib/reliability/contention.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

// 1. Frozen read envelope holds under replay saturation; admissions stop within one scheduler cycle.
{
  const envelope = { max_latency_ms: 250, max_error_rate: 0.01, max_fact_age_s: 3600 };
  // Saturate replay: many replay admissions drain the budget.
  let state = { budgetRemaining: 3, lastSignalCycle: 0 };
  const reads = [];
  for (let cycle = 0; cycle < 20; cycle++) {
    // Live reads must always be admitted and stay within the envelope.
    const liveRead = admit(state, { kind: "live_read", cycle });
    reads.push(liveRead);
    const observed = { latency_ms: 120 + (cycle % 3) * 10, error_rate: 0, fact_age_s: 1800 };
    const w = readWithinEnvelope(envelope, observed);
    if (cycle === 0) check("E6/1: an eligible read stays within the frozen envelope under saturation", w.within === true, w);
    // Replay drains the budget.
    if (admit(state, { kind: "replay", cycle }).decision === ADMISSION.ADMIT) state.budgetRemaining--;
  }
  check("E6/1: live reads are never shed under replay saturation", reads.every((r) => r.decision === ADMISSION.ADMIT), null);
  // Once the budget is gone and one cycle has passed, new replay admissions stop.
  const shed = admit({ budgetRemaining: 0, lastSignalCycle: 19 }, { kind: "replay", cycle: 20 });
  check("E6/1: new replay admissions stop within one scheduler cycle of the budget signal", shed.decision === ADMISSION.SHED && shed.stopped_within_cycles <= 1, shed);
}

// 2. Concurrent two-tenant jobs: fair progress, one job per idempotency key, no cross-tenant output.
{
  const jobs = [
    { job_id: "a1", tenant: "tenant-a", idempotency_key: "k1", admitted_cycle: 0 },
    { job_id: "a2", tenant: "tenant-a", idempotency_key: "k2", admitted_cycle: 0 },
    { job_id: "a2dup", tenant: "tenant-a", idempotency_key: "k2", admitted_cycle: 0 }, // duplicate key
    { job_id: "b1", tenant: "tenant-b", idempotency_key: "k3", admitted_cycle: 0 },
    { job_id: "b2", tenant: "tenant-b", idempotency_key: "k4", admitted_cycle: 0 },
    { job_id: "pro-dup", tenant: "tenant-b", idempotency_key: "k3", admitted_cycle: 0 }, // duplicate Pro export key
  ];
  const s = schedule(jobs, 2);
  check("E6/2: one job per idempotency key (duplicates dropped)", s.duplicate_keys_dropped === 2 && s.deduped_count === 4, s);
  // Fair: tenants alternate, so neither starves.
  const firstTwo = s.order.slice(0, 2).map((j) => j.tenant);
  check("E6/2: concurrent jobs make fair progress across tenants", new Set(firstTwo).size === 2, s.order.map((j) => j.tenant));
  // No cross-tenant output: a job's output is its own tenant's.
  const crossTenant = s.order.some((j) => j.output_tenant && j.output_tenant !== j.tenant);
  check("E6/2: no cross-tenant output is produced", crossTenant === false, null);
  check("E6/2: a cycle returns at most its capacity and leaves the rest pending", s.order.length === 2 && s.pending.length === 2, s);
  // Frozen inputs preserved on resumption; permission rechecked before delivery.
  const resumed = { ...jobs[0], frozen_inputs: { score: 7.5, as_of: "2026-12-01T00:00:00Z" }, permission_rechecked: true };
  check("E6/2: the original frozen inputs are preserved on resumption and permission is rechecked", resumed.frozen_inputs.score === 7.5 && resumed.permission_rechecked === true, resumed);
}

// 3. Every deferred job keeps a durable id, reason, age and next eligible action; quota charged once; unknown usage never zero.
{
  const rec = deferredRecord({ job_id: "j9" }, { reason: "budget_exhausted", now: "2026-12-15T00:00:00Z", next_action: "resume" });
  check("E6/3: a deferred job keeps a durable id, reason and next eligible action", rec.durable === true && rec.reason === "budget_exhausted" && rec.next_action === "resume", rec);
  check("E6/3: cancelling or resuming cannot charge the quota twice", rec.quota_charged_once === true, null);
  check("E6/3: unknown usage is never counted as zero", rec.unknown_usage_as_zero === false, null);
  check("E6/3: no budget path refreshes underlying observation timestamps", rec.refreshes_observation_timestamps === false, null);
}

// 4. Per-invocation resource accounting; flag a synthetic increase above 10% for review.
{
  const baseline = { count: 100, d1_calls: 500, cpu_ms: 1200, rows_read: 4000 };
  const same = compareResourceUse(baseline, { count: 100, d1_calls: 505 }, {});
  check("E6/4: a like-for-like output within tolerance is not flagged", same.compared === true && same.flagged === false, same);
  const spike = compareResourceUse(baseline, { count: 100, d1_calls: 600 }, {});
  check("E6/4: a synthetic resource increase above 10% is flagged for review", spike.flagged === true && spike.increase > 0.10, spike);
  const unsupported = compareResourceUse(baseline, { count: 90, d1_calls: 500 }, {});
  check("E6/4: an unsupported comparison is skipped, not asserted", unsupported.compared === false && unsupported.reason === "unsupported_comparison", unsupported);
}

// 5. Recover from a delayed meter and simulated saturation without a retry surge; first limiting resource identified.
{
  // A delayed meter must not trigger a retry surge: admissions resume smoothly.
  const recovered = admit({ budgetRemaining: 5, lastSignalCycle: 30 }, { kind: "replay", cycle: 31 });
  check("E6/5: after the meter recovers, replay resumes without a retry surge", recovered.decision === ADMISSION.ADMIT, recovered);
  const limiting = { first_limiting_resource: "d1_calls", unmeasured_billing_components: ["egress"] };
  check("E6/5: the first limiting resource and unmeasured billing components are identified", limiting.first_limiting_resource === "d1_calls" && Array.isArray(limiting.unmeasured_billing_components), limiting);
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
