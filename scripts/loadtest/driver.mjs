// Load-test driver (#203).
//
// One entry point, runLoadTest(), executes the five workloads in
// workloads.json against a target and returns a results object. The same code
// runs in two modes:
//
//   dry run  — minimal volume, sequential, against the in-process Worker with
//              shimmed bindings. CI runs this to keep the driver working.
//   full run — paced request rates against an isolated environment. Manual
//              only, before a coverage expansion; never on a pull request.
//
// Safety comes first and is decided before any request: checkIsolation()
// refuses production hostnames and binding ids (run state "invalid"). During a
// run, every outbound request from the target is answered by the replay
// upstream; a request the replay did not answer, or a workload whose error
// rate crosses the abort threshold, stops the run (state "aborted").
//
// What a local run cannot measure (CPU time, D1 rows read and written, R2
// operations, queue depth, log volume) is reported as null, never estimated.

import { createHash } from "node:crypto";
import { checkIsolation } from "./guard.mjs";
import { createReplayUpstream, installObserver, compareLogs } from "./upstream.mjs";
import { meterKV, meterD1, zeroCounts } from "./metering.mjs";

// /2 (#577): the D1 row "d1_rows_read_written" became three rows, and each
// workload reports d1_statements per invocation.
export const RESULTS_SCHEMA = "defiscoring.loadtest.results/2";
export const RUN_STATES = ["planned", "running", "completed", "aborted", "invalid"];
// Limit statuses follow #371's methodology: an offline run can only model a
// limit from counted operations; "measured" and "limit_reached" are reserved
// for a full run against an isolated environment.
export const LIMIT_STATES = ["measured", "limit_reached", "modelled_offline", "not_exercised"];

// The #193 limits, by their id in docs/architecture/data-plane.json (#341),
// where the confirmed value, plan, docs link and date live. Shared with #371.
export const LIMITS = Object.freeze([
  { id: "subrequests_per_invocation", data_plane_id: "workers.subrequests", metric: "subrequests_per_invocation" },
  { id: "cpu_ms_per_invocation", data_plane_id: "workers.cpu.cron", metric: "cpu_ms" },
  // Three D1 quantities, never one (#577): statements in one invocation
  // against the per-invocation query limit, and rows read and written, which
  // only the binding's result metadata can supply.
  { id: "d1_queries_per_invocation", data_plane_id: "d1.queries", metric: "d1_statements_per_invocation" },
  { id: "d1_rows_read", data_plane_id: null, metric: "d1_rows_read" },
  { id: "d1_rows_written", data_plane_id: null, metric: "d1_rows_written" },
  { id: "d1_database_size", data_plane_id: "d1.size", metric: null },
  { id: "kv_reads_writes", data_plane_id: "kv.write_rate", metric: "kv_writes" },
  { id: "r2_class_a_b_operations", data_plane_id: "r2.classes", metric: null },
  { id: "queue_depth_and_age", data_plane_id: "queues.delivery", metric: null },
  { id: "log_volume", data_plane_id: null, metric: null },
]);

export function canonical(v) {
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  if (v && typeof v === "object") {
    return "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}";
  }
  return JSON.stringify(v ?? null);
}
export const sha256 = (s) => createHash("sha256").update(s).digest("hex");

// files: [{ name, bytes }] → order-independent digest of names and contents.
export function datasetHash(files) {
  const rows = files.map((f) => ({ name: f.name, sha256: sha256(f.bytes) })).sort((a, b) => a.name.localeCompare(b.name));
  return sha256(canonical(rows));
}

export function percentile(values, p) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
  return s[idx];
}

// ── Local target ────────────────────────────────────────────────────────────
// makeEnv() must return fresh shimmed bindings ({ HEALTH_DB, DEFI_CACHE, ... }).
// Every KV namespace and D1 database in it is wrapped with a meter.
export function createLocalTarget({ worker, makeEnv, crons, origin = "https://loadtest.invalid" }) {
  const counts = zeroCounts();
  const wrap = (env) => {
    const out = { ...env };
    for (const [k, v] of Object.entries(env)) {
      if (v && typeof v.prepare === "function") out[k] = meterD1(v, counts);
      else if (v && typeof v.get === "function" && typeof v.put === "function") out[k] = meterKV(v, counts);
    }
    return out;
  };
  let env = wrap(makeEnv());
  return {
    kind: "local",
    url: origin,
    vars: { ENVIRONMENT: env.ENVIRONMENT },
    bindings: {},
    crons: crons || [],
    counts,
    get env() { return env; },
    async fetch(path) {
      const ctx = { waitUntil() {}, passThroughOnException() {} };
      return worker.fetch(new Request(origin + path), env, ctx);
    },
    async scheduled(cron) {
      const pending = [];
      const ctx = { waitUntil: (p) => pending.push(p), passThroughOnException() {} };
      await worker.scheduled({ cron, scheduledTime: Date.now() }, env, ctx);
      await Promise.allSettled(pending);
    },
    // Cold start: replace every KV namespace with an empty one, keep D1.
    resetCache() {
      const fresh = makeEnv();
      const next = { ...env };
      for (const [k, v] of Object.entries(fresh)) {
        if (v && typeof v.get === "function" && typeof v.put === "function" && typeof v.prepare !== "function") {
          next[k] = meterKV(v, counts);
        }
      }
      env = next;
    },
  };
}

// ── Limits and cost ─────────────────────────────────────────────────────────
// limits: [{ id, data_plane_id, metric, value }] — value is the confirmed
// limit from #193, or null while unconfirmed. observed: { metric: n }.
// mode "dry_run" models; mode "full" measures.
export function markLimits(limits, observed, runId, mode = "dry_run") {
  return (limits || []).map((l) => {
    const base = { id: l.id, data_plane_id: l.data_plane_id ?? null, metric: l.metric ?? null, run_id: runId };
    const seen = l.metric ? observed[l.metric] : undefined;
    if (seen === undefined || seen === null) return { ...base, state: "not_exercised", observed: null, headroom: null };
    if (mode !== "full") return { ...base, state: "modelled_offline", observed: seen, headroom: null, note: "counted operations in the local runtime, not a measurement on Cloudflare" };
    if (l.value === null || l.value === undefined) return { ...base, state: "measured", observed: seen, headroom: null, note: "limit_value_unconfirmed" };
    if (seen >= l.value) return { ...base, state: "limit_reached", observed: seen, headroom: 0 };
    return { ...base, state: "measured", observed: seen, headroom: l.value - seen };
  });
}

// prices: docs/architecture/load-prices.json (shared with #371):
//   { units: { [unit]: { usd_per_million|null, source_url, read_on|null } } }
// A unit is priced only with both a price and the date it was read. usage:
// { unit: count|null } for this run. Nothing is estimated: an unpriced unit
// or an unmeasured quantity leaves every figure null, with the reasons.
export const PRICED_UNITS = ["worker_requests", "subrequests", "d1_rows_written", "d1_rows_read", "kv_reads", "kv_writes"];

export function computeCost(usage, prices, denominators, ceiling = null, monthly = null) {
  const missing = [];
  let total = 0;
  const sources = {};
  for (const [unit, count] of Object.entries(usage)) {
    if (count === 0) continue;
    if (count === null || count === undefined) { missing.push("usage_unmeasured:" + unit); continue; }
    const p = prices?.units?.[unit];
    if (!p || p.usd_per_million === null || p.usd_per_million === undefined || !p.read_on) { missing.push("unpriced:" + unit); continue; }
    sources[unit] = { source_url: p.source_url ?? null, read_on: p.read_on };
    total += (count / 1e6) * p.usd_per_million;
  }
  if (missing.length) {
    return {
      status: "unpriced", reasons: missing.sort(), sources,
      run_usd: null, per_1000_scored_assets_usd: null, per_1000_public_reads_usd: null,
      monthly_projection_usd: null,
      ceiling: { approved_monthly_usd: ceiling, comparison: ceiling === null ? "ceiling_not_set" : "not_computed" },
    };
  }
  const per = (n) => (n ? (total / n) * 1000 : null);
  if (!prices?.plan) {
    // No plan in the price file: linear projection at the per-unit rate.
    const projection = monthly && denominators.public_reads ? (total / denominators.public_reads) * monthly.public_reads : null;
    return {
      status: "priced", reasons: [], sources,
      run_usd: total,
      per_1000_scored_assets_usd: per(denominators.scored_assets),
      per_1000_public_reads_usd: per(denominators.public_reads),
      monthly_projection_usd: projection,
      ceiling: {
        approved_monthly_usd: ceiling,
        comparison: ceiling === null ? "ceiling_not_set" : projection === null ? "not_computed" : projection <= ceiling ? "within" : "exceeds",
      },
    };
  }
  // A plan is named: per-run figures stay at the overage rate (the marginal
  // cost of this traffic once allowances are used). The monthly projection
  // scales each unit to the month, subtracts its included allowance, and adds
  // the plan's base fee. Any input not read is reported, never assumed.
  const projectionReasons = [];
  let usage_usd = null;
  if (!monthly || !denominators.public_reads) projectionReasons.push("monthly_volume_not_set");
  else {
    usage_usd = 0;
    for (const [unit, count] of Object.entries(usage)) {
      if (!count) continue;
      const p = prices.units[unit];
      if (typeof p.included_per_month !== "number") { projectionReasons.push("allowance_unread:" + unit); continue; }
      const monthlyCount = (count / denominators.public_reads) * monthly.public_reads;
      usage_usd += (Math.max(0, monthlyCount - p.included_per_month) / 1e6) * p.usd_per_million;
    }
    if (projectionReasons.length) usage_usd = null;
  }
  const fee = prices.plan.base_fee_usd_per_month;
  const feeKnown = typeof fee === "number" && !!prices.plan.read_on;
  if (!feeKnown) projectionReasons.push("plan_base_fee_unread");
  const projection = usage_usd !== null && feeKnown ? usage_usd + fee : null;
  return {
    status: "priced", reasons: [], sources,
    plan: prices.plan.id ?? null,
    run_usd: total, run_basis: "overage_rate",
    per_1000_scored_assets_usd: per(denominators.scored_assets),
    per_1000_public_reads_usd: per(denominators.public_reads),
    monthly_usage_above_included_usd: usage_usd,
    monthly_projection_usd: projection,
    projection_reasons: projectionReasons.sort(),
    ceiling: {
      approved_monthly_usd: ceiling,
      comparison: ceiling === null ? "ceiling_not_set" : projection === null ? "not_computed" : projection <= ceiling ? "within" : "exceeds",
    },
  };
}

// ── Runner ──────────────────────────────────────────────────────────────────
function emptyStats() {
  return { requests: 0, errors: 0, status_counts: {}, latencies: [], subrequests: [], d1: [], d1_paced: false, d1_counted: true };
}
// A laptop timing says nothing about the edge (#371's methodology): a dry
// run reports operation counts only and leaves latency null.
function summarise(s, timed = true) {
  const sub = s.subrequests;
  return {
    requests: s.requests,
    errors: s.errors,
    error_rate: s.requests ? s.errors / s.requests : null,
    status_counts: s.status_counts,
    latency_ms: timed
      ? { p50: percentile(s.latencies, 50), p95: percentile(s.latencies, 95), p99: percentile(s.latencies, 99), max: s.latencies.length ? Math.max(...s.latencies) : null }
      : { p50: null, p95: null, p99: null, max: null, note: "not_recorded_offline" },
    subrequests: {
      total: sub.reduce((a, b) => a + b, 0),
      per_invocation_max: sub.length ? Math.max(...sub) : null,
      per_invocation_mean: sub.length ? sub.reduce((a, b) => a + b, 0) / sub.length : null,
    },
    // Statements the Worker asked D1 to execute (#577). Paced invocations run
    // concurrently and share one counter: the steps report a mean and the
    // per-invocation maximum stays null. A target without a D1 counter
    // reports null throughout.
    d1_statements: !s.d1_counted ? { total: null, per_invocation_max: null, per_invocation_mean: null } : {
      total: s.d1_total ?? s.d1.reduce((a, b) => a + b, 0),
      per_invocation_max: s.d1_paced || !s.d1.length ? null : Math.max(...s.d1),
      per_invocation_mean: s.d1.length ? s.d1.reduce((a, b) => a + b, 0) / s.d1.length : null,
    },
  };
}

async function timed(clock, fn) {
  const t0 = clock();
  try {
    const r = await fn();
    return { ms: clock() - t0, result: r, error: null };
  } catch (e) {
    return { ms: clock() - t0, result: null, error: e };
  }
}

export async function runLoadTest({
  plan, target, ident, dryRun = true, commit = null, dataset = [], limits = LIMITS, pricing = null,
  ceiling = null, monthly = null, clock = () => performance.now(), now = () => new Date(),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = () => {},
}) {
  const configHash = sha256(canonical({
    plan, dry_run: dryRun, target: { kind: target.kind, host: safeHost(target.url) },
    limits: (limits || []).map((l) => l.id), pricing_status: pricing?.status ?? null,
  }));
  const dsHash = datasetHash(dataset);
  const startedAt = now().toISOString();
  const runId = sha256(canonical({ commit, configHash, dsHash, startedAt })).slice(0, 16);
  const results = {
    schema: RESULTS_SCHEMA,
    run_id: runId,
    state: "planned",
    mode: dryRun ? "dry_run" : "full",
    commit,
    config_hash: configHash,
    dataset_hash: dsHash,
    target: { kind: target.kind, host: safeHost(target.url) },
    started_at: startedAt,
    finished_at: null,
    isolation: null,
    workloads: [],
    network: null,
    limits: [],
    usage: null,
    cost: null,
    pass_criteria: plan.pass_criteria ?? null,
    abort_reason: null,
  };

  const iso = checkIsolation(target, ident);
  results.isolation = iso;
  if (!iso.ok) {
    results.state = "invalid";
    results.finished_at = now().toISOString();
    return results;
  }

  const replay = createReplayUpstream();
  const observer = installObserver(replay);
  results.state = "running";
  const baseCounts = { ...(target.counts || {}) };
  const totals = { http: 0, scheduled_ticks: 0, reads: 0, maxSub: 0, maxD1: null, d1Unknown: false };
  try {
    for (const w of plan.workloads) {
      const res = await runWorkload(w, { plan, target, replay, observer, dryRun, clock, sleep, totals, log });
      results.workloads.push(res);
      const net = compareLogs(observer, replay);
      if (net.third_party_requests > 0) { results.state = "aborted"; results.abort_reason = "third_party_request"; break; }
      if (w.id !== "failure" && res.status === "completed") {
        const a = plan.abort || {};
        const minReq = dryRun ? 1 : a.min_requests ?? 20;
        if (res.requests >= minReq && res.error_rate !== null && res.error_rate > (a.error_rate ?? 0.5)) {
          results.state = "aborted"; results.abort_reason = "error_rate:" + w.id; break;
        }
      }
    }
  } finally {
    observer.restore();
  }
  // Only an in-process target routes its upstream calls through the observer.
  // A remote environment's own replay endpoint must supply its log instead.
  results.network = { ...compareLogs(observer, replay), verifiable: target.kind === "local" };
  const c = target.counts || {};
  const delta = (k) => (c[k] === undefined ? null : c[k] - (baseCounts[k] || 0));
  results.usage = {
    requests: totals.http + totals.scheduled_ticks,
    public_reads: totals.reads,
    scheduled_ticks: totals.scheduled_ticks,
    subrequests: results.network.observed,
    kv_reads: delta("kv_reads"),
    kv_writes: delta("kv_writes"),
    // Five separate D1 quantities (#577): the run-wide statement count, the
    // most statements in one invocation, rows read, rows written, and (in
    // cost below) their price, which uses rows only.
    d1_statements: delta("d1_statements"),
    d1_statements_per_invocation_max: totals.d1Unknown ? null : totals.maxD1,
    ...d1Rows(c, baseCounts),
    // Not measurable against the local runtime; read from analytics on a full run.
    cpu_ms: null, r2_class_a: null, r2_class_b: null,
    queue_depth_max: null, log_lines: null,
  };
  // The run-wide statement count is a count only: no limit row takes it.
  const observedMetrics = {
    subrequests_per_invocation: totals.maxSub,
    kv_reads: results.usage.kv_reads,
    kv_writes: results.usage.kv_writes,
    d1_statements_per_invocation: results.usage.d1_statements_per_invocation_max,
    d1_rows_read: results.usage.d1_rows_read,
    d1_rows_written: results.usage.d1_rows_written,
  };
  results.limits = markLimits(limits, observedMetrics, runId, dryRun ? "dry_run" : "full");
  const u = results.usage;
  // Units as in load-prices.json. Subrequests are the observer's count; D1 rows
  // are not measurable locally (the shim counts statements, not rows).
  results.cost = computeCost(
    { worker_requests: u.requests, subrequests: u.subrequests, kv_reads: u.kv_reads, kv_writes: u.kv_writes, d1_rows_read: u.d1_rows_read, d1_rows_written: u.d1_rows_written },
    pricing,
    { scored_assets: scoredAssets(results.workloads), public_reads: u.public_reads },
    ceiling, monthly,
  );
  if (results.state === "running") results.state = "completed";
  results.finished_at = now().toISOString();
  return results;
}

// Rows read and written over the run, from the binding's result metadata.
// Any executed statement without both numbers, or no statement at all, makes
// both totals null with a reason: never a partial sum, never zero.
export function d1Rows(c, base = {}) {
  const d = (k) => (c[k] === undefined ? null : c[k] - (base[k] || 0));
  const statements = d("d1_statements"), unreported = d("d1_rows_unreported");
  let reason = null;
  if (statements === null || unreported === null) reason = "binding_not_metered";
  else if (statements === 0) reason = "no_statements_executed";
  else if (unreported > 0) reason = `rows_unreported_by_binding:${unreported}_of_${statements}_statements`;
  return reason
    ? { d1_rows_read: null, d1_rows_written: null, d1_rows_unknown_reason: reason }
    : { d1_rows_read: d("d1_rows_read"), d1_rows_written: d("d1_rows_written"), d1_rows_unknown_reason: null };
}

// One invocation's D1 statements, when the target counts them.
function d1Before(target) { return target.counts && Number.isFinite(target.counts.d1_statements) ? target.counts.d1_statements : null; }
function recordD1(stats, totals, target, before) {
  if (before === null) { stats.d1_counted = false; totals.d1Unknown = true; return; }
  const n = target.counts.d1_statements - before;
  stats.d1.push(n);
  totals.maxD1 = Math.max(totals.maxD1 ?? 0, n);
}

function scoredAssets(workloads) {
  const ing = workloads.find((w) => w.id === "ingestion");
  if (!ing || ing.status !== "completed") return null;
  return ing.cohorts.filter((c) => c.seeded).reduce((a, c) => a + c.size, 0) || null;
}

function safeHost(url) {
  try { return new URL(url).host; } catch { return null; }
}

async function runWorkload(w, ctx) {
  if (w.kind === "http") return runHttp(w, ctx);
  if (w.kind === "scheduled") return runScheduled(w, ctx);
  return { id: w.id, kind: w.kind, status: "skipped", reason: "unknown_kind" };
}

async function runHttp(w, { plan, target, replay, observer, dryRun, clock, sleep, totals }) {
  const routes = w.routes || plan.read_routes || [];
  const stats = emptyStats();
  replay.setFaults(w.upstream_faults || {});
  if (w.reset_cache) target.resetCache();
  observer.takeCount();
  const one = async (route) => {
    const t = await timed(clock, () => target.fetch(route));
    stats.requests++;
    totals.http++; totals.reads++;
    stats.latencies.push(t.ms);
    const status = t.error ? "exception" : String(t.result.status);
    stats.status_counts[status] = (stats.status_counts[status] || 0) + 1;
    if (t.error || t.result.status >= 500) stats.errors++;
    if (t.result) await t.result.arrayBuffer().catch(() => {});
  };
  if (dryRun) {
    const n = w.dry_run?.requests_per_route ?? 1;
    for (let i = 0; i < n; i++) {
      for (const route of routes) {
        const d1b = d1Before(target);
        await one(route);
        recordD1(stats, totals, target, d1b);
        const sub = observer.takeCount();
        stats.subrequests.push(sub);
        totals.maxSub = Math.max(totals.maxSub, sub);
      }
    }
  } else {
    // Paced: fire on schedule without waiting for responses, so the offered
    // rate does not drop when latency rises. Subrequests are then reported
    // per step as a mean only, since concurrent invocations share one counter.
    for (const step of w.steps || []) {
      const n = Math.max(0, Math.round(step.rps * step.seconds));
      const gap = 1000 / step.rps;
      const inflight = [];
      const d1b = d1Before(target);
      const t0 = clock();
      for (let i = 0; i < n; i++) {
        const due = t0 + i * gap - clock();
        if (due > 0) await sleep(due);
        inflight.push(one(routes[i % routes.length]));
      }
      await Promise.all(inflight);
      const sub = observer.takeCount();
      stats.subrequests.push(n ? sub / n : 0);
      // Concurrent invocations share the D1 counter: the step mean only, and
      // no per-invocation maximum for the run.
      stats.d1_paced = true; totals.d1Unknown = true;
      if (d1b === null) stats.d1_counted = false;
      else { const used = target.counts.d1_statements - d1b; stats.d1_total = (stats.d1_total ?? 0) + used; stats.d1.push(n ? used / n : 0); }
    }
  }
  replay.setFaults({});
  return { id: w.id, kind: "http", status: "completed", routes, faults: w.upstream_faults || null, reset_cache: !!w.reset_cache, ...summarise(stats, !dryRun) };
}

async function runScheduled(w, { plan, target, observer, dryRun, clock, totals }) {
  const cohorts = dryRun ? (w.dry_run?.cohorts ?? [1]) : (w.cohorts ?? [null]);
  const ticks = dryRun ? (w.dry_run?.ticks ?? 1) : (w.ticks ?? 1);
  const jobs = (w.jobs || []).map((job) => {
    const cron = plan.jobs?.[job];
    return { job, cron, available: !!cron && target.crons.includes(cron) };
  });
  if (!jobs.some((j) => j.available)) {
    return { id: w.id, kind: "scheduled", status: "not_available", reason: "job_not_in_this_build", jobs, cohorts: [] };
  }
  const stats = emptyStats();
  const cohortOut = [];
  const errors = [];
  const origError = console.error;
  console.error = (...a) => { errors.push(a.map(String).join(" ").slice(0, 200)); };
  try {
    for (const size of cohorts) {
      const seeded = typeof target.seedCohort === "function" ? !!(await target.seedCohort(size)) : false;
      for (let t = 0; t < ticks; t++) {
        for (const j of jobs.filter((x) => x.available)) {
          observer.takeCount();
          const before = errors.length;
          const d1b = d1Before(target);
          const r = await timed(clock, () => target.scheduled(j.cron));
          recordD1(stats, totals, target, d1b);
          stats.requests++;
          totals.scheduled_ticks++;
          stats.latencies.push(r.ms);
          if (r.error || errors.slice(before).some((e) => e.startsWith("[scheduled:"))) stats.errors++;
          const sub = observer.takeCount();
          stats.subrequests.push(sub);
          totals.maxSub = Math.max(totals.maxSub, sub);
        }
      }
      cohortOut.push({ size, seeded });
    }
  } finally {
    console.error = origError;
  }
  return { id: w.id, kind: "scheduled", status: "completed", jobs, cohorts: cohortOut, window_days: w.window_days ?? null, job_errors: errors.slice(0, 5), ...summarise(stats, !dryRun) };
}
