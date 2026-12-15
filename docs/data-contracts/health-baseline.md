# Health baseline export (`health-baseline/v1`)

Owner: Session 07 (S07-N46). Source: `worker/lib/health-baseline.js`. Test: `test/health-baseline.mjs` (offline, synthetic).

`job-lag.js` says its thresholds are provisional until the one-week baseline #148 asks for has been recorded. This export has the shape that baseline is read in. It reads `job_runs` only and changes nothing. It does not suggest thresholds: observed values sit next to the thresholds in use, and the owner decides.

## Window

The window is the 7 whole UTC days before the start of today. A partly elapsed today is never reported as a short day.

## Coverage, one value per job-day

| value | meaning |
|---|---|
| `no_instrument` | The day ends before the first `job_runs` row of any job. Recording had not started, so this says nothing about the job. |
| `disabled` | The job is switched off by configuration (today only `ingest` via `INGEST_ENABLED`) and recorded no run. Expected, not a gap. |
| `absent` | Recording was on and the job is enabled, but no run row exists. A real gap. |
| `partial` | Fewer runs than the cron implies (`expected_runs`). |
| `full` | At least as many runs as the cron implies. |

Absent coverage is listed in `absent[]` (`{job, day, reason}`) and never reads as zero. `complete` is true only when every job-day of every enabled job is `full`. Observations with nothing to observe are `null`, not `0`. Rows for jobs outside `JOB_CATALOG` are named in `uncatalogued_jobs`.

## Per job

- `days[]`: `day`, `coverage`, `expected_runs`, `runs_recorded`, `outcomes` (`ok`/`partial`/`failed`/`skipped`/`aborted`/`running`), `items_attempted`, `items_failed`.
- `observed`: `runs`, `max_gap_ms` (between consecutive starts), `max_consecutive_failures` (`failed` and `aborted`), `max_duration_ms`.
- `thresholds_in_use`: `not_firing_after_ms`, `consecutive_failures`, `lag_budget_ms`, `provisional: true`.

A silence that runs to the end of the window has no later run, so `max_gap_ms` does not show it. The `absent` days carry that signal.

## Unavailable

With no database, `available` is `false` and `reason` is `no_database`. When `job_runs` is unreadable (migration 0016 not applied), `reason` is `job_runs_unreadable`. Neither case is ever reported as an empty healthy week.

## Status (owner decisions, 2026-12-14)

- **Synthetic only for now.** The baseline is built from the synthetic fixture in `test/health-baseline.mjs`. A real week needs a production export, which stays with the owner; nothing in this repository reads production.
- **`consecutive_failures` is 2**, set by the owner (it was 3). `not_firing_after_ms` (3 × schedule) and `lag_budget_ms` (24 h) stay provisional, so `thresholds_in_use.provisional` stays `true`.

When the owner wants the real baseline, this read-only query returns exactly the columns `weekBaseline` reads, for the same window (the 7 whole UTC days before today, plus the first-row time used for `no_instrument`). It has no `detail`, `error_class` or `release` column, so no free text leaves the database:

```sql
SELECT job, started_at, finished_at, outcome, items_attempted, items_failed
FROM job_runs
WHERE started_at >= (CAST(strftime('%s', 'now', 'start of day', '-7 days') AS INTEGER) * 1000)
  AND started_at <  (CAST(strftime('%s', 'now', 'start of day') AS INTEGER) * 1000)
ORDER BY job, started_at;
SELECT MIN(started_at) AS at FROM job_runs;
```

The rows can be loaded into a local D1 (`node:sqlite` via `test/d1.mjs`) and passed to `weekBaseline(env, { now })` offline, with `now` set to the export day.

Not wired to a route. Exposing it (admin JSON or a report-only script) goes through #200 and the admin shell owner (#438).
