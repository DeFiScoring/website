// worker/lib/job-lag.js — observable queue lag per scheduled job (#148).
// ----------------------------------------------------------------------------
// Reads job_runs / work_items (migration 0016, #142) and answers, per job:
// how much is due, how old the oldest due item is, what is in progress or
// parked, when the job last fired and last succeeded, how recent runs went,
// and which ONE state that adds up to:
//
//   disabled — switched off on purpose (#753); due work is still reported
//              and never reads as stalled, not_firing or healthy
//   unknown  — no run recorded yet (never reads as healthy)
//   not_firing — runs recorded, but no invocation within N × schedule
//   stalled  — invocations, but none completed within N × schedule
//   failing  — the last K runs all failed
//   capped   — the last run stopped on its budget (outcome 'aborted')
//   lagging  — succeeding, but the oldest due item is older than the budget
//   idle     — nothing due
//   healthy
//
// The three cases operators confuse — cron not firing, firing but failing,
// firing and succeeding while the backlog grows — are distinct states with
// distinct warnings.
//
// Thresholds are configuration; the defaults are provisional until the
// one-week baseline #148 asks for is recorded.
//
// Beside the state, `monitoring` says whether it can still be trusted (#753):
// `uncertain` once no run has completed for two intervals. It comes before the
// alarm (not_firing and stalled wait for missed_intervals) and changes no state.
// ----------------------------------------------------------------------------

import { COMPLETED_SKIPS, runStatus } from "./jobs.js";
import { monitoringState } from "./reliability/coverage-reconcile.js";

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;

// The scheduled jobs that exist today, with their cron interval (from
// wrangler.jsonc `triggers.crons`; test/job-lag.mjs pins the two together).
export const JOB_CATALOG = Object.freeze({
  "retention-prune": { cron: "17 3 * * *", interval_ms: DAY, owner_issue: "#142" },
  "sanctions-refresh": { cron: "17 3 * * *", interval_ms: DAY, owner_issue: "#116" },
  "review-queue": { cron: "17 3 * * *", interval_ms: DAY, owner_issue: "#235" },
  "report-drafts": { cron: "17 3 * * *", interval_ms: DAY, owner_issue: "#782" },
  "report-retention": { cron: "17 3 * * *", interval_ms: DAY, owner_issue: "#234" },
  "reconcile-registry": { cron: "17 3 * * *", interval_ms: DAY, owner_issue: "#154" },
  "evaluate-inclusion": { cron: "17 3 * * *", interval_ms: DAY, owner_issue: "#153" },
  "alert-scan": { cron: "*/5 * * * *", interval_ms: 5 * MIN, owner_issue: "#148" },
  "rescore": { cron: "*/15 * * * *", interval_ms: 15 * MIN, owner_issue: "#143" },
  "ingest": { cron: "*/30 * * * *", interval_ms: 30 * MIN, owner_issue: "#144" },
  "build-snapshot": { cron: "*/30 * * * *", interval_ms: 30 * MIN, owner_issue: "#165" },
  "control-events": { cron: "*/30 * * * *", interval_ms: 30 * MIN, owner_issue: "#508" },
});

export const DEFAULT_THRESHOLDS = Object.freeze({
  missed_intervals: 3,      // no invocation / completion within 3 × schedule
  consecutive_failures: 2,  // the last 2 runs failed (owner decision; was 3)
  lag_budget_ms: 24 * HOUR, // oldest due item older than this = lagging
  window_ms: DAY,           // attempts/failures window
  recent_runs: 5,
});

const n = (v) => Number(v || 0);

// A job whose queue is not work_items (ingestion keeps per-partition state in
// job_checkpoints) passes `queue`: async (env, now) → { depth, oldest_due_at,
// in_progress, parked, total, detail? } | null. null falls back to work_items.
//
// `disabled`: { reason, since? } when the job is intentionally off (see
// parseDisabledJobs). A disabled job is distinguishable from a stalled one.
// What the owner does when a job enters each alerting state (#148). Every
// state that raises a warning has an entry; healthy and idle raise none.
// The owner is the job's owner_issue in JOB_CATALOG.
export const JOB_RECOVERY = Object.freeze({
  unknown: "Confirm the job_runs table is readable and the job's cron trigger is deployed; no verdict is possible until a run is recorded.",
  not_firing: "Check the cron trigger in the deployed Worker config against JOB_CATALOG and the last deploy; once fixed, confirm a new row appears in job_runs.",
  stalled: "Find the run that started and did not finish (job_runs, then Worker logs by run id); let its lease expire rather than clearing it by hand, then confirm the next run finishes.",
  failing: "Read error_class on the failed runs and the Worker logs; fix the cause or roll back the last release. Do not raise the retry count to hide it.",
  capped: "Work is carried to the next tick. If it stays capped for several ticks, raise the per-run budget or split the batch through the owner issue.",
  lagging: "Runs succeed but the backlog is older than its budget: check per-item failures and throughput, then add capacity or defer work under the documented contention limits.",
});

function alertFields(job, state) {
  const action = JOB_RECOVERY[state] ?? null;
  return { owner_issue: JOB_CATALOG[job]?.owner_issue ?? null, recovery_action: action };
}

// Each recorded run is one evaluation; one that failed or never finished is not
// a good one, and neither is one that was skipped because it could not work
// (COMPLETED_SKIPS). A run still inside its lease says nothing yet. `completedAt` is
// the last completed run, which may be older than the recent runs read.
function monitoringOf(runs, completedAt, interval, now) {
  const at = (ms) => new Date(Number(ms)).toISOString();
  const evaluations = runs.filter((r) => r.status !== "running")
    .map((r) => ({ at: at(r.started_at + (r.duration_ms ?? 0)), ok: r.completed, rows: 1 }));
  if (completedAt != null) evaluations.push({ at: at(completedAt), ok: true, rows: 1 });
  const { state, last_good_at, age_ms, reasons } = monitoringState(evaluations, { interval_ms: interval, now: at(now) });
  return { state, last_good_at, age_ms, reasons };
}

export async function jobLag(env, job, { now = Date.now(), thresholds = {}, intervalMs, queue: queueOf, disabled = null } = {}) {
  const t = { ...DEFAULT_THRESHOLDS, ...thresholds };
  const interval = intervalMs ?? JOB_CATALOG[job]?.interval_ms ?? DAY;
  const db = env.HEALTH_DB;
  let queue, recent, lastOk, lastInvocation, windowAgg;
  try {
    [queue, recent, lastOk, windowAgg] = await Promise.all([
      db.prepare(
        `SELECT
           SUM(CASE WHEN state IN ('due','succeeded','failed_retryable') AND due_at <= ? THEN 1 ELSE 0 END) AS depth,
           MIN(CASE WHEN state IN ('due','succeeded','failed_retryable') AND due_at <= ? THEN due_at END) AS oldest_due_at,
           SUM(CASE WHEN state = 'in_progress' THEN 1 ELSE 0 END) AS in_progress,
           SUM(CASE WHEN state = 'failed_parked' THEN 1 ELSE 0 END) AS parked,
           SUM(CASE WHEN state = 'failed_retryable' THEN 1 ELSE 0 END) AS retrying,
           SUM(CASE WHEN state = 'due' AND total_attempts = 0 THEN 1 ELSE 0 END) AS never_attempted,
           COUNT(*) AS total
         FROM work_items WHERE job = ?`,
      ).bind(now, now, job).first().then(async (wi) => (queueOf ? (await queueOf(env, now)) ?? wi : wi)),
      db.prepare(
        `SELECT id, started_at, finished_at, lease_expires_at, outcome, items_attempted, items_failed,
                subrequests_used, error_class, detail
           FROM job_runs WHERE job = ? ORDER BY started_at DESC, id DESC LIMIT ?`,
      ).bind(job, t.recent_runs).all(),
      db.prepare(`SELECT MAX(finished_at) AS at FROM job_runs WHERE job = ? AND outcome = 'ok'`).bind(job).first(),
      db.prepare(
        `SELECT COALESCE(SUM(items_attempted),0) AS attempts, COALESCE(SUM(items_failed),0) AS failures,
                MAX(finished_at) AS last_finished_at
           FROM job_runs WHERE job = ? AND started_at >= ?`,
      ).bind(job, now - t.window_ms).first(),
    ]);
  } catch (e) {
    if (/no such table/i.test(String(e && e.message))) return { job, state: "unknown", available: false, reason: "tables_missing", monitoring: disabled ? null : monitoringOf([], null, interval, now), ...alertFields(job, "unknown") };
    throw e;
  }

  const runs = (recent.results || []).map((r) => ({
    status: runStatus(r, now),
    started_at: r.started_at,
    duration_ms: r.finished_at != null ? r.finished_at - r.started_at : null,
    subrequests: r.subrequests_used,
    items: r.items_attempted,
    failed: r.items_failed,
    error_class: r.error_class,
  }));
  lastInvocation = runs[0]?.started_at ?? null;
  const evaluated = (recent.results || []).map((r, i) => ({
    ...runs[i], completed: ["ok", "partial", "aborted"].includes(runs[i].status) || (runs[i].status === "skipped" && COMPLETED_SKIPS.includes(r.detail)),
  }));
  const { at: lastFinished, completed_at: lastCompleted } = await db.prepare(
    `SELECT MAX(finished_at) AS at, MAX(CASE WHEN outcome IN ('ok','partial','aborted') OR (outcome = 'skipped' AND detail IN (SELECT value FROM json_each(?))) THEN finished_at END) AS completed_at
       FROM job_runs WHERE job = ? AND finished_at IS NOT NULL`,
  ).bind(JSON.stringify(COMPLETED_SKIPS), job).first();

  const depth = n(queue?.depth);
  const oldestDueAge = queue?.oldest_due_at != null ? Math.max(0, now - queue.oldest_due_at) : null;
  let consecutiveFailures = 0;
  for (const r of runs) { if (r.status === "failed") consecutiveFailures++; else break; }

  const limit = t.missed_intervals * interval;
  let state, warning = null;
  if (disabled) {
    state = "disabled";
    const since = disabled.since != null ? Number(disabled.since) : null;
    const invokedSince = since != null && lastInvocation != null && lastInvocation > since;
    warning = `${job}: disabled (${disabled.reason || "no reason recorded"}); ${depth} due item(s) are not being processed`
      + (invokedSince ? " — yet invocations are still being recorded." : ".");
  } else if (!runs.length) {
    state = "unknown";
    warning = `${job}: no run has been recorded — cannot tell whether the cron fires.`;
  } else if (now - lastInvocation > limit) {
    state = "not_firing";
    warning = `${job}: cron not firing — no invocation in ${Math.round((now - lastInvocation) / MIN)} min (schedule every ${Math.round(interval / MIN)} min).`;
  } else if (lastFinished == null || now - lastFinished > limit) {
    state = "stalled";
    warning = `${job}: firing but not completing — invocations recorded, no run finished in ${t.missed_intervals} × schedule.`;
  } else if (consecutiveFailures >= t.consecutive_failures) {
    state = "failing";
    warning = `${job}: firing but failing — the last ${consecutiveFailures} runs failed (last error: ${runs[0].error_class || "unknown"}).`;
  } else if (runs[0].status === "aborted") {
    state = "capped";
    warning = `${job}: the last run stopped on its budget; work is being carried to the next tick.`;
  } else if (oldestDueAge != null && oldestDueAge > t.lag_budget_ms) {
    state = "lagging";
    warning = `${job}: firing and succeeding but the backlog is growing — ${depth} due, oldest ${Math.round(oldestDueAge / HOUR)} h overdue.`;
  } else if (depth === 0) {
    state = "idle";
  } else {
    state = "healthy";
  }

  return {
    job,
    available: true,
    state,
    warning,
    ...(disabled ? { disabled: { reason: disabled.reason || null, since: disabled.since ?? null } } : {}),
    ...(warning ? alertFields(job, state) : { owner_issue: JOB_CATALOG[job]?.owner_issue ?? null, recovery_action: null }),
    // Null for a job that is off: no run is expected, so none is missing.
    monitoring: disabled ? null : monitoringOf(evaluated, lastCompleted, interval, now),
    schedule_interval_ms: interval,
    depth,
    oldest_due_age_ms: oldestDueAge,
    in_progress: n(queue?.in_progress),
    parked: n(queue?.parked),
    // Kept apart from parked: work that has never been tried (a new or
    // unreached item) is not work that failed and was set aside, and work
    // that failed and will be retried is neither (S07-N45).
    never_attempted: n(queue?.never_attempted),
    retrying: n(queue?.retrying),
    queued_total: n(queue?.total),
    ...(queue?.detail ? { queue_detail: queue.detail } : {}),
    attempts_window: n(windowAgg?.attempts),
    failures_window: n(windowAgg?.failures),
    window_ms: t.window_ms,
    last_invocation_at: lastInvocation,
    last_finished_at: lastFinished ?? null,
    last_success_at: lastOk?.at ?? null,
    consecutive_failures: consecutiveFailures,
    cap_hit: runs[0]?.status === "aborted",
    recent_runs: runs,
  };
}

// opts.queues: { [job]: queue reader } for jobs whose queue is not work_items.
// opts.disabled: { [job]: { reason, since? } } (parseDisabledJobs).
export async function allJobLag(env, opts = {}) {
  const { queues = {}, disabled = {}, ...rest } = opts;
  const out = [];
  for (const job of Object.keys(JOB_CATALOG)) out.push(await jobLag(env, job, { ...rest, queue: queues[job], disabled: disabled[job] || null }));
  return out;
}

/**
 * Parse the optional DISABLED_JOBS variable: "job=reason;job2=reason2".
 * Unknown job names and malformed entries are ignored (and returned in
 * `ignored`) so a typo cannot hide a real job. Unset → {}. Setting it is an
 * operator decision; nothing in the repository sets it.
 */
export function parseDisabledJobs(value) {
  const out = {};
  const ignored = [];
  for (const part of String(value || "").split(";").map((x) => x.trim()).filter(Boolean)) {
    const m = /^([a-z0-9-]+)=(.{1,120})$/.exec(part);
    if (!m || !JOB_CATALOG[m[1]]) { ignored.push(part.slice(0, 40)); continue; }
    out[m[1]] = { reason: m[2].trim() };
  }
  return Object.defineProperty(out, "ignored", { value: ignored, enumerable: false });
}

/**
 * Expected-slot ledger (#753). Given the job's interval and the runs it
 * recorded (scheduled_at, outcome), list every UTC slot in [from, to) and
 * its status:
 *   satisfied — at least one run in the slot finished 'ok'
 *   skipped   — ran and had nothing to do, or nothing configured to do (not due)
 *   running   — a run of the slot is still inside its lease at `now` (not due)
 *   failed    — runs in the slot, none of the above (still due)
 *   missing   — no run in a slot that has ended (still due)
 *   open      — the current slot, not ended yet
 * A duplicate run fills only its own slot; it never satisfies a neighbour,
 * so a dropped run stays due however many extra runs land elsewhere.
 */
export function slotLedger({ intervalMs, from, to, runs = [], now = to }) {
  if (!(intervalMs > 0) || !(to > from)) throw new TypeError("slotLedger: interval and a non-empty range required");
  const first = Math.floor(from / intervalMs) * intervalMs;
  const bySlot = new Map();
  for (const r of runs) {
    if (r.scheduled_at == null) continue;
    const slot = Math.floor(Number(r.scheduled_at) / intervalMs) * intervalMs;
    if (slot < first || slot >= to) continue;
    const list = bySlot.get(slot) || [];
    list.push(r);
    bySlot.set(slot, list);
  }
  const slots = [];
  let duplicates = 0;
  for (let slot = first; slot < to; slot += intervalMs) {
    const list = bySlot.get(slot) || [];
    duplicates += Math.max(0, list.length - 1);
    const status = list.some((r) => r.outcome === "ok") ? "satisfied"
      : list.some((r) => r.outcome === "skipped") ? "skipped"
      : list.some((r) => r.outcome == null && Number(r.lease_expires_at) > now) ? "running"
      : list.length ? "failed"
      : slot + intervalMs > to ? "open" : "missing";
    slots.push({ slot, runs: list.length, status });
  }
  const due = slots.filter((x) => x.status === "missing" || x.status === "failed");
  return {
    slots, duplicates,
    due: due.map((x) => x.slot),
    oldest_due_slot: due.length ? due[0].slot : null,
    counts: slots.reduce((c, x) => ({ ...c, [x.status]: (c[x.status] || 0) + 1 }), {}),
  };
}

/**
 * Expected-slot summary per catalogued job over the last 24 hours (#753), so
 * a run that never happened is visible even when the next one succeeded.
 * Slots before the first run ever recorded are left out (nothing was being
 * recorded). A run still in progress leaves the current slot `open`.
 * Returns null when job_runs is absent or empty.
 */
export async function slotReport(env, { now = Date.now(), windowMs = DAY } = {}) {
  let runs, first;
  try {
    [runs, first] = await Promise.all([
      env.HEALTH_DB.prepare(
        `SELECT job, scheduled_at, outcome, lease_expires_at FROM job_runs WHERE started_at >= ? AND scheduled_at IS NOT NULL`,
      ).bind(now - windowMs - DAY).all().then((r) => r.results || []),
      env.HEALTH_DB.prepare(`SELECT MIN(started_at) AS at FROM job_runs`).first(),
    ]);
  } catch (e) {
    if (/no such table/i.test(String(e && e.message))) return null;
    throw e;
  }
  if (first?.at == null) return null;
  const out = {};
  for (const [job, { interval_ms: intervalMs }] of Object.entries(JOB_CATALOG)) {
    // Back to the slot the window opens in, so a daily job always has one ended
    // slot; but only slots that began after recording did.
    const from = Math.max(Math.floor((now - windowMs) / intervalMs), Math.ceil(Number(first.at) / intervalMs)) * intervalMs;
    const current = Math.floor(now / intervalMs) * intervalMs;
    if (!(now > from)) { out[job] = { window: { from, to: now }, counts: {}, duplicates: 0, oldest_due_slot: null }; continue; }
    const mine = runs.filter((r) => r.job === job && !(r.outcome == null && Number(r.scheduled_at) >= current));
    const { counts, duplicates, oldest_due_slot } = slotLedger({ intervalMs, from, to: now, runs: mine });
    out[job] = { window: { from, to: now }, counts, duplicates, oldest_due_slot };
  }
  return out;
}

// One structured log line per run, for Workers logs queries. No subject ids.
export function runLogLine(run, result = {}, lag = null) {
  return JSON.stringify({
    evt: "job_run",
    job: run?.job ?? null,
    run_id: run?.id ?? null,
    outcome: result.outcome ?? null,
    attempted: n(result.attempted),
    succeeded: n(result.succeeded),
    failed: n(result.failed),
    subrequests: n(result.subrequests),
    duration_ms: result.duration_ms ?? null,
    lag_ms: lag?.oldest_due_age_ms ?? null,
    depth: lag?.depth ?? null,
    release: run?.release ?? null,
  });
}

// Public-safe aggregate: per job, only when it last succeeded. No counts of
// subjects, no subject ids. Feeds the dataset "data as of" label (#146).
export async function publicDataAsOf(env) {
  try {
    const { results } = await env.HEALTH_DB.prepare(
      `SELECT job, MAX(finished_at) AS as_of FROM job_runs WHERE outcome = 'ok' GROUP BY job`,
    ).all();
    const out = {};
    for (const job of Object.keys(JOB_CATALOG)) {
      const r = (results || []).find((x) => x.job === job);
      out[job] = r && r.as_of ? new Date(r.as_of).toISOString() : null;
    }
    return out;
  } catch (e) {
    if (/no such table/i.test(String(e && e.message))) return null;
    throw e;
  }
}
