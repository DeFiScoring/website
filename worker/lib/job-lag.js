// worker/lib/job-lag.js — observable queue lag per scheduled job (#148).
// ----------------------------------------------------------------------------
// Reads job_runs / work_items (migration 0016, #142) and answers, per job:
// how much is due, how old the oldest due item is, what is in progress or
// parked, when the job last fired and last succeeded, how recent runs went,
// and which ONE state that adds up to:
//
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
// ----------------------------------------------------------------------------

import { runStatus } from "./jobs.js";

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;

// The scheduled jobs that exist today, with their cron interval (from
// wrangler.jsonc `triggers.crons`; test/job-lag.mjs pins the two together).
export const JOB_CATALOG = Object.freeze({
  "retention-prune": { cron: "17 3 * * *", interval_ms: DAY, owner_issue: "#142" },
  "sanctions-refresh": { cron: "17 3 * * *", interval_ms: DAY, owner_issue: "#116" },
  "review-queue": { cron: "17 3 * * *", interval_ms: DAY, owner_issue: "#235" },
  "alert-scan": { cron: "*/5 * * * *", interval_ms: 5 * MIN, owner_issue: "#148" },
  "rescore": { cron: "*/15 * * * *", interval_ms: 15 * MIN, owner_issue: "#143" },
  "ingest": { cron: "*/30 * * * *", interval_ms: 30 * MIN, owner_issue: "#144" },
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

export async function jobLag(env, job, { now = Date.now(), thresholds = {}, intervalMs, queue: queueOf } = {}) {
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
                subrequests_used, error_class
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
    if (/no such table/i.test(String(e && e.message))) return { job, state: "unknown", available: false, reason: "tables_missing", ...alertFields(job, "unknown") };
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
  const lastFinished = (await db.prepare(
    `SELECT MAX(finished_at) AS at FROM job_runs WHERE job = ? AND finished_at IS NOT NULL`,
  ).bind(job).first()).at;

  const depth = n(queue?.depth);
  const oldestDueAge = queue?.oldest_due_at != null ? Math.max(0, now - queue.oldest_due_at) : null;
  let consecutiveFailures = 0;
  for (const r of runs) { if (r.status === "failed") consecutiveFailures++; else break; }

  const limit = t.missed_intervals * interval;
  let state, warning = null;
  if (!runs.length) {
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
    ...(warning ? alertFields(job, state) : { owner_issue: JOB_CATALOG[job]?.owner_issue ?? null, recovery_action: null }),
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
export async function allJobLag(env, opts = {}) {
  const { queues = {}, ...rest } = opts;
  const out = [];
  for (const job of Object.keys(JOB_CATALOG)) out.push(await jobLag(env, job, { ...rest, queue: queues[job] }));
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
