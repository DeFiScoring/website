// worker/lib/health-baseline.js — one-week health export shape (S07-N46, #148).
// ----------------------------------------------------------------------------
// job-lag.js says its thresholds are "provisional until the one-week baseline
// #148 asks for is recorded". This is the shape of that baseline: per job, per
// UTC day, what job_runs actually holds, set against what the cron schedule
// says should be there, and against the thresholds job-lag uses today.
//
// The point of the shape is that ABSENT COVERAGE IS MARKED, never read as
// zero. Each job-day has exactly one `coverage` value:
//
//   no_instrument — the day ends before the first job_runs row of ANY job:
//                   recording had not started (migration 0016 not applied or
//                   not yet deployed). Says nothing about the job.
//   disabled      — the job is switched off by configuration and recorded no
//                   run that day. Expected, not a gap.
//   absent        — recording was on, the job is enabled, and no run row
//                   exists for that day. A real gap.
//   partial       — fewer runs than the schedule implies.
//   full          — at least as many runs as the schedule implies.
//
// `complete` is true only when every enabled job-day is `full` and has a queue
// sample. Nothing here
// suggests new thresholds: the observed values sit next to the provisional
// ones and the owner decides.
// ----------------------------------------------------------------------------

import { JOB_CATALOG, DEFAULT_THRESHOLDS, parseDisabledJobs } from "./job-lag.js";

export const BASELINE_SCHEMA = "health-baseline/v1";
export const COVERAGE = Object.freeze(["no_instrument", "disabled", "absent", "partial", "full"]);

const DAY = 86_400_000;
const FAILED = new Set(["failed", "aborted"]);

const peak = (days, key) => days.reduce((m, x) => (x.queue?.[key] == null ? m : Math.max(m ?? 0, x.queue[key])), null);

// Which catalog jobs are switched off by configuration: DISABLED_JOBS, and
// ingestion, the snapshot builder, the registry jobs and the control-event collector through their own switches.
export const JOB_SWITCH = Object.freeze({ ingest: "INGEST_ENABLED", "build-snapshot": "RANK_SNAPSHOT_JOB_ENABLED",
  "reconcile-registry": "RECONCILE_ENABLED", "evaluate-inclusion": "INCLUSION_JOB_ENABLED", "control-events": "CONTROL_EVENTS_ENABLED" });
export function disabledJobs(env) {
  const off = new Set(Object.keys(parseDisabledJobs(env?.DISABLED_JOBS)));
  for (const [job, name] of Object.entries(JOB_SWITCH)) if (String(env?.[name] ?? "") !== "1") off.add(job);
  return off;
}

// Queue depth and lag are not columns of job_runs, so each scheduled run adds
// what it saw to one row per job and UTC day in job_checkpoints (0016), in a
// single statement. The job name must match pruneJobRuns() in jobs.js.
const SAMPLES = "queue-samples";
export async function recordQueueSample(env, job, { depth, oldest_due_age_ms = null }, { now, runId = null }) {
  if (!Number.isFinite(depth)) return;
  const day = Math.floor(now / DAY) * DAY;
  try {
    await env.HEALTH_DB.prepare(
      `INSERT INTO job_checkpoints (job, partition_key, cursor, as_of, version, run_id, updated_at)
       VALUES ('${SAMPLES}', ?1, json_object('samples', 1, 'depth_max', ?2, 'lag_ms_max', ?3), ?4, 1, ?5, ?6)
       ON CONFLICT (job, partition_key) DO UPDATE SET version = version + 1, run_id = excluded.run_id, updated_at = excluded.updated_at,
         cursor = json_object('samples', json_extract(cursor, '$.samples') + 1,
           'depth_max', max(json_extract(cursor, '$.depth_max'), ?2),
           'lag_ms_max', NULLIF(max(IFNULL(json_extract(cursor, '$.lag_ms_max'), -1), IFNULL(?3, -1)), -1))`,
    ).bind(`${job}|${new Date(day).toISOString().slice(0, 10)}`, depth, oldest_due_age_ms, day, runId, now).run();
  } catch (e) {
    console.warn(`[scheduled] ${job}: queue sample not stored:`, (e && e.message) || e);
  }
}

// days: whole UTC days ending at the start of `now`'s UTC day, so a partly
// elapsed today never reads as a short day.
export async function weekBaseline(env, { now = Date.now(), days = 7, catalog = JOB_CATALOG, thresholds = {} } = {}) {
  const t = { ...DEFAULT_THRESHOLDS, ...thresholds };
  const to = Math.floor(now / DAY) * DAY;
  const from = to - days * DAY;
  const base = { schema: BASELINE_SCHEMA, generated_at: now, window: { from, to, days }, source: "job_runs" };
  const db = env?.HEALTH_DB;
  if (!db) return { ...base, available: false, reason: "no_database", complete: false, absent: [], jobs: {} };

  let rows, first, samples;
  try {
    [rows, first, samples] = await Promise.all([
      db.prepare(
        `SELECT job, started_at, finished_at, outcome, items_attempted, items_failed, subrequests_used
           FROM job_runs WHERE started_at >= ? AND started_at < ?
          ORDER BY job, started_at, id`,
      ).bind(from, to).all().then((r) => r.results || []),
      db.prepare(`SELECT MIN(started_at) AS at FROM job_runs`).first(),
      db.prepare(`SELECT partition_key, cursor FROM job_checkpoints WHERE job = '${SAMPLES}' AND as_of >= ? AND as_of < ?`)
        .bind(from, to).all().then((r) => new Map((r.results || []).map((x) => [x.partition_key, JSON.parse(x.cursor)]))),
    ]);
  } catch (e) {
    return { ...base, available: false, reason: "job_runs_unreadable", complete: false, absent: [], jobs: {} };
  }

  const firstRecord = first?.at == null ? null : Number(first.at);
  const off = disabledJobs(env);
  const byJob = new Map(Object.keys(catalog).map((j) => [j, []]));
  const uncatalogued = new Set();
  for (const r of rows) {
    if (byJob.has(r.job)) byJob.get(r.job).push(r);
    else uncatalogued.add(r.job);
  }

  const jobs = {};
  const absent = [];
  let complete = true;
  for (const [job, runs] of byJob) {
    const interval = catalog[job].interval_ms;
    const expected = Math.max(1, Math.round(DAY / interval));
    const enabled = !off.has(job);
    const perDay = [];
    for (let d = from; d < to; d += DAY) {
      const dayRuns = runs.filter((r) => r.started_at >= d && r.started_at < d + DAY);
      const outcomes = { ok: 0, partial: 0, failed: 0, skipped: 0, aborted: 0, running: 0 };
      for (const r of dayRuns) outcomes[r.finished_at == null ? "running" : r.outcome] += 1;
      let coverage;
      if (firstRecord == null || d + DAY <= firstRecord) coverage = "no_instrument";
      else if (dayRuns.length === 0) coverage = enabled ? "absent" : "disabled";
      else coverage = dayRuns.length >= expected ? "full" : "partial";
      if (enabled && coverage !== "full") complete = false;
      if (coverage === "absent" || coverage === "no_instrument") absent.push({ job, day: new Date(d).toISOString().slice(0, 10), reason: coverage });
      const day = new Date(d).toISOString().slice(0, 10), queue = samples.get(`${job}|${day}`) ?? null;
      // A day with runs but no queue sample is missing depth and lag, so the week is not complete.
      if (enabled && !queue) complete = false;
      perDay.push({
        day,
        coverage,
        expected_runs: expected,
        runs_recorded: dayRuns.length,
        outcomes,
        items_attempted: dayRuns.reduce((s, r) => s + Number(r.items_attempted || 0), 0),
        items_failed: dayRuns.reduce((s, r) => s + Number(r.items_failed || 0), 0),
        subrequests: dayRuns.reduce((s, r) => s + Number(r.subrequests_used || 0), 0),
        queue, // { samples, depth_max, lag_ms_max }, or null when none was taken; lag is null when nothing was due
      });
    }

    // Observations to set against the provisional thresholds. Null, not 0,
    // when there is nothing to observe.
    let maxGap = null, streak = 0, maxStreak = null, maxDuration = null, maxSubrequests = null;
    for (let i = 0; i < runs.length; i++) {
      const r = runs[i];
      if (i > 0) maxGap = Math.max(maxGap ?? 0, r.started_at - runs[i - 1].started_at);
      if (r.finished_at != null) {
        maxSubrequests = Math.max(maxSubrequests ?? 0, Number(r.subrequests_used || 0));
        maxDuration = Math.max(maxDuration ?? 0, r.finished_at - r.started_at);
        streak = FAILED.has(r.outcome) ? streak + 1 : 0;
        maxStreak = Math.max(maxStreak ?? 0, streak);
      }
    }

    jobs[job] = {
      cron: catalog[job].cron,
      enabled,
      days_full: perDay.filter((x) => x.coverage === "full").length,
      days_absent: perDay.filter((x) => x.coverage === "absent").length,
      days: perDay,
      observed: {
        runs: runs.length,
        max_gap_ms: maxGap,
        max_consecutive_failures: maxStreak,
        max_duration_ms: maxDuration,
        max_subrequests: maxSubrequests,
        max_depth: peak(perDay, "depth_max"),
        max_lag_ms: peak(perDay, "lag_ms_max"),
      },
      thresholds_in_use: {
        not_firing_after_ms: t.missed_intervals * interval,
        consecutive_failures: t.consecutive_failures,
        lag_budget_ms: t.lag_budget_ms,
        provisional: true,
      },
    };
  }

  return {
    ...base,
    available: true,
    first_record_at: firstRecord,
    complete,
    absent,
    uncatalogued_jobs: [...uncatalogued].sort(),
    jobs,
  };
}
