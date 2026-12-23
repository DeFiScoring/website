# Health baseline export (`health-baseline/v1`)

Owner: Session 07 (S07-N46). Source: `worker/lib/health-baseline.js`. Test: `test/health-baseline.mjs` (offline, synthetic).

`job-lag.js` says its thresholds are provisional until the one-week baseline #148 asks for has been recorded. This export has the shape that baseline is read in. It reads `job_runs` and the daily queue samples, and changes nothing. It does not suggest thresholds: observed values sit next to the thresholds in use, and the owner decides.

## Window

The window is the 7 whole UTC days before the start of today. A partly elapsed today is never reported as a short day.

## Coverage, one value per job-day

| value | meaning |
|---|---|
| `no_instrument` | The day ends before the first `job_runs` row of any job. Recording had not started, so this says nothing about the job. |
| `disabled` | The job is switched off by configuration (`DISABLED_JOBS`, or `INGEST_ENABLED` for `ingest`) and recorded no run. Expected, not a gap. |
| `absent` | Recording was on and the job is enabled, but no run row exists. A real gap. |
| `partial` | Fewer runs than the cron implies (`expected_runs`). |
| `full` | At least as many runs as the cron implies. |

Absent coverage is listed in `absent[]` (`{job, day, reason}`) and never reads as zero. `complete` is true only when every job-day of every enabled job is `full` and has a queue sample. Observations with nothing to observe are `null`, not `0`. Rows for jobs outside `JOB_CATALOG` are named in `uncatalogued_jobs`.

## Per job

- `days[]`: `day`, `coverage`, `expected_runs`, `runs_recorded`, `outcomes` (`ok`/`partial`/`failed`/`skipped`/`aborted`/`running`), `items_attempted`, `items_failed`, `subrequests`, and `queue`: `{ samples, depth_max, lag_ms_max }`, or `null` when no sample was taken.
- `observed`: `runs`, `max_gap_ms` (between consecutive starts), `max_consecutive_failures` (`failed` and `aborted`), `max_duration_ms`, `max_subrequests`, `max_depth`, `max_lag_ms`. Lag is `null` when nothing was due.
- `thresholds_in_use`: `not_firing_after_ms`, `consecutive_failures`, `lag_budget_ms`, `provisional: true`.

A silence that runs to the end of the window has no later run, so `max_gap_ms` does not show it. The `absent` days carry that signal.

## Queue samples

`job_runs` has no depth or lag column. After each scheduled run, `worker/lib/scheduled-run.js` adds the queue it saw to one `job_checkpoints` row per job and UTC day (job `queue-samples`, partition `<job>|<day>`), keeping the count and the daily peaks. `pruneJobRuns` removes them with the runs they describe. A failed write is logged and never changes the job's result.

## Unavailable

With no database, `available` is `false` and `reason` is `no_database`. When `job_runs` is unreadable (migration 0016 not applied), `reason` is `job_runs_unreadable`. Neither case is ever reported as an empty healthy week.

## Status (owner decisions, 2026-12-14)

- **Synthetic only for now.** The baseline is built from the synthetic fixture in `test/health-baseline.mjs`. A real week needs a production export, which stays with the owner; nothing in this repository reads production.
- **`consecutive_failures` is 2**, set by the owner (it was 3). `not_firing_after_ms` (3 × schedule) and `lag_budget_ms` (24 h) stay provisional, so `thresholds_in_use.provisional` stays `true`.

When the owner wants the real baseline, this read-only query returns exactly the columns `weekBaseline` reads, for the same window (the 7 whole UTC days before today, plus the first-row time used for `no_instrument`). It has no `detail`, `error_class` or `release` column, so no free text leaves the database:

```sql
SELECT job, started_at, finished_at, outcome, items_attempted, items_failed, subrequests_used
FROM job_runs
WHERE started_at >= (CAST(strftime('%s', 'now', 'start of day', '-7 days') AS INTEGER) * 1000)
  AND started_at <  (CAST(strftime('%s', 'now', 'start of day') AS INTEGER) * 1000)
ORDER BY job, started_at;
SELECT MIN(started_at) AS at FROM job_runs;
SELECT partition_key, cursor, as_of FROM job_checkpoints WHERE job = 'queue-samples';
```

The rows can be loaded into a local D1 (`node:sqlite` via `test/d1.mjs`) and passed to `weekBaseline(env, { now })` offline, with `now` set to the export day.

## Objectives register

`docs/data-contracts/objectives.json` (DeFiScoring/website#254) lists one entry per freshness dataset in `worker/lib/freshness.js` (`DATASETS`) and per documented public surface (`GET /api/admin/health`, `GET /api/v1/rankings/{cohort}`). Every entry is provisional and not set: `status` is `not_yet_set`, `value` and `baseline_ref` are `null`, and the owner issue is #254. No entry is a target yet.

A number may enter the register only after an owner-approved measured baseline exists. Such an entry needs `status: "set"`, a `direction`, a `baseline_ref` that starts with `bl_`, the register `version` in which it was set, and a `changelog` entry for that version naming it. `validateRegister` in `validation/lib/objectives.js` rejects a register that breaks any of these, and any register version above 1 without its changelog entry.

`attainment(series, objective)` reads a series of interval values against one entry and returns `state` (`met`, `missed`, `unknown` or `not_yet_set`), `observed` (the mean of the present intervals) and `missing_intervals`. A null or `not_yet_set` objective returns `not_yet_set`, never `met`. An interval with no number is missing. An entry may carry `max_missing_share`; a larger missing share gives `unknown`. Without it the stricter rule applies: any missing interval gives `unknown`, so a gap is never read as good. The checks are in `test/health-baseline.mjs` on five synthetic series (steady, slow drift, single outage, missing intervals, step change).

### Effective dates and versions

A set entry also carries `effective_from` (YYYY-MM-DD). When a value changes, the earlier one moves to the entry's `history` as `{version, value, direction, baseline_ref, effective_from, effective_to}`. Each `effective_to` equals the next period's `effective_from`, so the periods tile with no gap and no overlap.

Every version, current or historical, needs a changelog entry that names the objective. `objectiveAt(entry, date)` returns the value in effect on a date. Before the first `effective_from` there is no target.

### Consequence of a miss

`consequence(attainment, entry, {since})` applies the entry's documented consequence automatically. The entry chooses it in `on_miss`; `label_stale` is the default.

| `on_miss` | What happens | Data status shown |
|---|---|---|
| `label_stale` | Readers see the dataset as stale. Values stay, dated. | `stale` |
| `withhold` | The current value is withheld. History stays readable. | `unavailable` |
| `review` | An operator review is opened, and the public label still changes. | `stale` |

The public labels are:
- "Within its freshness target"
- "Below its freshness target since {date}"
- "Target attainment unknown: measurements are missing"
- "No target set yet"

They describe a target and its attainment history, never a guarantee. A drift fixture in `test/health-baseline.mjs` shows the label changing when the target is missed.

### Growth under objectives

`growthAllowed(headroom, requirement, growth)` refuses cohort growth when, after the proposed growth, any required constraint would keep less free capacity than `requirement.min_free_share`. The constraints are queue, database, storage and provider quota. Used capacity is assumed to scale with the cohort.

Each refusal names its constraint, with one of these reasons:
- `headroom_below_requirement`, with the free share after growth;
- `headroom_unmeasured`;
- `requirement_not_set` when no requirement exists. Growth is refused until the owner sets one.

### Cost per asset after an expansion

`expansionCostReport(before, after, prices)` reports cost per asset for queue, database and storage on both sides of an expansion, and the change. It follows the same price-sheet rules as `costPerThousand`: the sheet needs a source and a capture date, and a component without a price makes the report `incomplete`, never zero.

All of these run on synthetic figures. The register itself stays `not_yet_set` until the owner approves a measured baseline.

## Reading it

`GET /api/admin/health?view=baseline` returns `{ success, baseline }` for a staff
session with `health.read`. It is computed on request from `job_runs` and is not
stored. The baseline #148 asks for is this body, saved after seven full days of
recorded runs in the deployed Worker (`complete: true`).
