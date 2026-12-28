// test/reliability-contention.mjs — Reliability E6 (#758).
// ----------------------------------------------------------------------------
// Protect live reads and Pro report jobs from replay saturation and tenant
// contention. Offline; the scheduler and tenants are synthetic.
//
//   node test/reliability-contention.mjs
// ----------------------------------------------------------------------------
import { readWithinEnvelope, admit, schedule, deferredRecord, compareResourceUse, ADMISSION, makeDeferralLedger, deliver, simulate, applyPolicy, DEFAULT_POLICY, LANES, RESOURCE_METRICS } from "../worker/lib/reliability/contention.js";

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
  // No cross-tenant output: delivery refuses another tenant's output.
  check("E6/2: delivery refuses another tenant's output", deliver(jobs[0], { tenant: "tenant-b" }).reason === "cross_tenant_output" && deliver(jobs[0], { tenant: "tenant-a" }).delivered === true, null);
  check("E6/2: a cycle returns at most its capacity and leaves the rest pending", s.order.length === 2 && s.pending.length === 2, s);
  // Frozen inputs preserved on resumption; permission rechecked before delivery.
  const L = makeDeferralLedger({ quota: 10 });
  const job = { job_id: "a1", tenant: "tenant-a", frozen_inputs: { score: "7.5", observed_at: "2026-12-01T00:00:00Z" } };
  L.defer(job, { reason: "budget_exhausted", now: "2026-12-15T00:00:00Z", next_action: "resume" });
  job.frozen_inputs.score = "9.9"; // the caller's object changes after deferral
  let asked = 0;
  const denied = L.resume("a1", { now: "2026-12-15T00:05:00Z", permitted: () => { asked++; return false; } });
  const ok = L.resume("a1", { now: "2026-12-15T00:10:00Z", permitted: () => { asked++; return true; } });
  check("E6/2: resumption returns the original frozen inputs, not later edits", ok.ok && ok.frozen_inputs.score === "7.5" && Object.isFrozen(ok.frozen_inputs), ok);
  check("E6/2: permission is rechecked on every resume and a denial blocks delivery", asked === 2 && denied.reason === "permission_denied", { asked, denied });
}

// 3. Every deferred job keeps a durable id, reason, age and next eligible action; quota charged once; unknown usage never zero.
{
  const rec = deferredRecord({ job_id: "j9" }, { reason: "budget_exhausted", now: "2026-12-15T01:00:00Z", deferred_at: "2026-12-15T00:00:00Z", next_action: "resume" });
  check("E6/3: a deferred job keeps a durable id, reason and next eligible action", rec.durable === true && rec.reason === "budget_exhausted" && rec.next_action === "resume", rec);
  check("E6/3: its age is computed from the clock (1 h), not stored as 0", rec.age_ms === 3600000, rec);
  const L = makeDeferralLedger({ quota: 2 });
  L.defer({ job_id: "j1", tenant: "t" }, { reason: "budget_exhausted", now: "2026-12-15T00:00:00Z", next_action: "resume" });
  L.defer({ job_id: "j1", tenant: "t" }, { reason: "budget_exhausted", now: "2026-12-15T00:30:00Z", next_action: "resume" });
  check("E6/3: deferring again keeps the original deferral time, so age keeps growing", L.get("j1", "2026-12-15T02:00:00Z").age_ms === 7200000, L.get("j1", "2026-12-15T02:00:00Z"));
  const c1 = L.charge("j1");
  L.cancel("j1", "2026-12-15T03:00:00Z");
  const c2 = L.charge("j1");
  const c3 = L.charge("j1");
  check("E6/3: cancelling or resuming cannot charge the quota twice", c1.charged && !c2.charged && c2.reason === "already_charged" && !c3.charged && L.quota().used === 1, { c1, c2, c3, q: L.quota() });
  check("E6/3: a cancelled job cannot be resumed", L.resume("j1", { now: "2026-12-15T04:00:00Z", permitted: () => true }).reason === "cancelled", null);
  L.meter("j1", "cpu_ms", 40); L.meter("j2", "cpu_ms", null); L.meter("j3", "cpu_ms", NaN);
  const u = L.usage("cpu_ms");
  check("E6/3: unknown usage is never counted as zero (total stays null)", u.total === null && u.unknown === 2 && u.known_sum === 40, u);
  L.meter("j4", "rows_read", 0);
  check("E6/3: a measured zero is a real zero", L.usage("rows_read").total === 0, L.usage("rows_read"));
  const obs = { price: "1.00", observed_at: "2026-12-14T00:00:00Z" };
  const L2 = makeDeferralLedger({ quota: 1 });
  L2.defer({ job_id: "j5", tenant: "t", frozen_inputs: { obs } }, { reason: "budget_exhausted", now: "2026-12-15T00:00:00Z", next_action: "resume" });
  L2.resume("j5", { now: "2026-12-16T00:00:00Z", permitted: () => true });
  check("E6/3: no budget path refreshes underlying observation timestamps", obs.observed_at === "2026-12-14T00:00:00Z" && L2.get("j5").frozen_inputs.obs.observed_at === "2026-12-14T00:00:00Z", L2.get("j5"));
}

// 4. Per-invocation resource accounting, per resource; flag a synthetic increase above 10% for review.
{
  const baseline = { count: 100, d1_calls: 500, statements: 900, rows_read: 4000, rows_written: 100, cpu_ms: 1200, object_ops: 20, retries: 3 };
  const same = compareResourceUse(baseline, { ...baseline, d1_calls: 505 }, {});
  check("E6/4: like-for-like output within tolerance is not flagged", same.compared === true && same.flagged === false && same.tolerance === 0.10, same);
  check("E6/4: every resource is reported separately", RESOURCE_METRICS.every((m) => same.metrics[m] && same.metrics[m].baseline === baseline[m]), Object.keys(same.metrics));
  const spike = compareResourceUse(baseline, { ...baseline, d1_calls: 600 }, {});
  check("E6/4: a synthetic D1 increase above 10% is flagged for review", spike.flagged === true && spike.flagged_metrics.join() === "d1_calls", spike.flagged_metrics);
  const rows = compareResourceUse(baseline, { ...baseline, rows_written: 111 }, {});
  check("E6/4: an increase in rows written alone is flagged, D1 calls unchanged", rows.flagged_metrics.join() === "rows_written" && rows.metrics.d1_calls.flagged === false, rows.flagged_metrics);
  const edge = compareResourceUse(baseline, { ...baseline, cpu_ms: 1320 }, {});
  check("E6/4: exactly +10% is within tolerance", edge.flagged === false, edge.metrics.cpu_ms);
  const unmeasured = compareResourceUse(baseline, { ...baseline, object_ops: null }, {});
  check("E6/4: an unmeasured resource is skipped with a reason, never compared as 0", unmeasured.skipped.some((x) => x.metric === "object_ops" && x.reason === "metric_unmeasured") && !("object_ops" in unmeasured.metrics), unmeasured.skipped);
  const unsupported = compareResourceUse(baseline, { ...baseline, count: 90 }, {});
  check("E6/4: an unsupported comparison is skipped, not asserted", unsupported.compared === false && unsupported.reason === "unsupported_comparison", unsupported);
}

// 5. Isolated driver scenarios: lanes, delayed meter, saturation, retry surge, first limiting resource.
{
  const reads = (c) => [{ job_id: `r${c}a`, lane: "current_read", tenant: "tenant-a" }, { job_id: `r${c}b`, lane: "current_read", tenant: "tenant-b" }];
  const replay = (c, n) => Array.from({ length: n }, (_, i) => ({ job_id: `p${c}-${i}`, lane: "replay", tenant: i % 2 ? "tenant-a" : "tenant-b" }));
  // Burst of replay plus live reads.
  const burst = simulate({ cycles: 6, arrivals: (c) => [...reads(c), ...replay(c, 40), { job_id: `pro${c}`, lane: "pro_report", tenant: "tenant-a" }], budget: Infinity });
  check("E6/5 burst: every live read is served in its arrival cycle", burst.traces.every((t) => t.served.current_read === 2) && burst.oldest_wait_cycles.current_read === 0, burst.oldest_wait_cycles);
  check("E6/5 burst: the Pro report lane keeps its reserved capacity under replay saturation", burst.traces.every((t) => t.served.pro_report >= 1), burst.traces.map((t) => t.served));
  check("E6/5 burst: replay never exceeds its lane concurrency", burst.traces.every((t) => t.served.replay <= DEFAULT_POLICY.lanes.replay.max_concurrency), null);
  check("E6/5 burst: replay's oldest wait is reported", burst.oldest_wait_cycles.replay > 0, burst.oldest_wait_cycles);
  // Exhausted budget: replay shed one cycle after the signal; reads continue.
  const ex = simulate({ cycles: 8, arrivals: (c) => [...reads(c), ...replay(c, 4)], budget: 10 });
  const sig = ex.traces.findIndex((t) => t.shed.replay > 0);
  check("E6/5 exhausted budget: replay admissions stop within one cycle of the signal", sig > 0 && ex.traces.slice(sig).every((t) => t.served.replay === 0), ex.traces.map((t) => [t.served.replay, t.shed.replay]));
  check("E6/5 exhausted budget: live reads are still served", ex.traces.every((t) => t.served.current_read === 2), null);
  // Delayed meter: the signal arrives later, but the stop still holds once seen.
  const delayed = simulate({ cycles: 10, arrivals: (c) => [...reads(c), ...replay(c, 4)], budget: 10, meterDelay: 2 });
  const sigD = delayed.traces.findIndex((t) => t.shed.replay > 0);
  check("E6/5 delayed meter: shedding starts later than with a prompt meter, and then holds", sigD > sig && delayed.traces.slice(sigD).every((t) => t.served.replay === 0), [sig, sigD]);
  // Partial outage then recovery: retries are bounded per cycle, so no surge.
  const po = simulate({ cycles: 10, arrivals: (c) => (c < 3 ? replay(c, 4) : []), outage: (c) => c < 4 });
  check("E6/5 partial outage: retries per cycle never exceed the policy cap", po.max_retries_in_a_cycle <= DEFAULT_POLICY.max_retries_per_cycle, po.max_retries_in_a_cycle);
  check("E6/5 partial outage: the queue drains after recovery", po.traces.at(-1).queued.replay === 0, po.traces.at(-1).queued);
  // First limiting resource and unmeasured billing components.
  const long = simulate({ cycles: 40, arrivals: (c) => [...reads(c), ...replay(c, 4)] });
  // Independent answer: the resource with the fewest jobs before its limit (limit / cost per job).
  const expected = Object.entries(DEFAULT_POLICY.limits).filter(([r, l]) => l != null && DEFAULT_POLICY.cost[r] > 0)
    .map(([r, l]) => [r, l / DEFAULT_POLICY.cost[r]]).sort((a, b) => a[1] - b[1])[0][0];
  check("E6/5: the first limiting resource matches an independent limit/cost calculation", long.first_limiting_resource === expected && expected === "d1_calls", [long.first_limiting_resource, expected]);
  const { policy: rowsHeavy } = applyPolicy(DEFAULT_POLICY, { cost: { ...DEFAULT_POLICY.cost, rows_read: 400 } });
  check("E6/5: a different cost profile moves the first limiting resource", simulate({ policy: rowsHeavy, cycles: 40, arrivals: (c) => [...reads(c), ...replay(c, 4)] }).first_limiting_resource === "rows_read", null);
  check("E6/5: unmeasured billing components are listed, not assumed free", long.unmeasured_billing_components.join() === "egress_bytes", long.unmeasured_billing_components);
  // Reversible policy configuration.
  const { policy, revert } = applyPolicy(DEFAULT_POLICY, { lanes: { replay: { max_concurrency: 1 } } });
  const tight = simulate({ policy, cycles: 3, arrivals: (c) => replay(c, 4) });
  check("E6/5: a policy change takes effect (replay capped at 1)", tight.traces.every((t) => t.served.replay <= 1), null);
  check("E6/5: the policy change is reversible to the exact original", JSON.stringify(revert()) === JSON.stringify(DEFAULT_POLICY), null);
  check("E6/5: per-lane traces cover every lane every cycle", long.traces.every((t) => LANES.every((l) => l in t.served && l in t.queued)), null);
  const dup = simulate({ cycles: 2, arrivals: (c) => (c === 0 ? [{ job_id: "x1", lane: "pro_report", tenant: "tenant-a", idempotency_key: "exp-1" }, { job_id: "x2", lane: "pro_report", tenant: "tenant-a", idempotency_key: "exp-1" }] : []) });
  check("E6/5: a duplicate Pro export in the driver runs once", dup.traces.reduce((s, t) => s + t.served.pro_report, 0) === 1, null);
}
{
  const job = (tenant, job_id) => ({ job_id, lane: "pro_report", tenant, idempotency_key: "exp-1" });
  const two = simulate({ cycles: 4, arrivals: (c) => (c === 0 ? [job("tenant-a", "x1"), job("tenant-b", "y1"), job("tenant-b", "y2")] : []) });
  check("E6/5: two tenants that use the same idempotency key each get their job, once", two.traces.reduce((s, t) => s + t.served.pro_report, 0) === 2, two.traces.map((t) => t.served));
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
