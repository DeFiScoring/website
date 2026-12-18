# First-cohort collection and feature-computation schedule (#182)

Status: **specification, not running.** The schedule is `COHORT_SCHEDULE` in `worker/lib/cohort-schedule.js`, and `test/cohort-schedule.mjs` checks it against `docs/models/evidence-manifest.json`. No collector is built (every manifest entry is `not_built`), and the run is **not wired** to a cron tick. Wiring it is a router change, requested from S03 on #200.

## Cadence

Daily. This follows the owner's #170 rule of seven consecutive daily snapshots before a cohort step widens. The intended trigger is the existing daily tick `17 3 * * *` (03:17 UTC) in `wrangler.jsonc`, so no new cron is needed. The snapshot date is the UTC date of the tick.

## Order of one run

Every stage evaluates at one time, `as_of` = the tick.

| Stage | Reads | Writes | Starts after |
|---|---|---|---|
| `collect` | Manifest entries whose collector kind is `scheduled` | Observations through the #197 contract (`collectRiskPage`) | — |
| `curated_review` | Manifest entries whose collector kind is `curated_record`, with as-of, review-by, source and author role | Nothing new. A record past its review-by date is refused (`curated_review_expired`). | — |
| `compute` | Observations ingested at or before `as_of` | Features and one coverage record per subject (`computeAndRecord`) | `collect`, `curated_review` |
| `publish` | The coverage records | The gated snapshot (#179). Each subject is rated or withheld. | `compute` |

`planRun(manifest, tick)` returns this plan for one tick: the entries in each input stage, every feature the manifest's collection blocks name, and the classes to publish. The plan is deterministic.

## Failures, retries and budgets

- **Attempts.** One attempt per input per tick. A failed attempt is recorded, and the input reads `unavailable`. An earlier value is never carried forward as fresh. A later tick is the retry.
- **Freshness budgets.** These are unset (#146), so every input reads `budget_unset` and never counts as fresh. `planRun` lists them. A budget shorter than one day could never read fresh at the next run; `budgetFitsCadence` refuses one.
- **Run cost.** Subrequests and CPU time are measured per run and recorded. Their limits are set after baseline measurement.

## What blocks running it

- Collectors: each manifest entry names its owner and blocker.
- Licence records (#195): deferred. Synthetic data only.
- Freshness budgets (#146).
- Router wiring of the daily tick (S03).
