## Unreleased — First-cohort collection and feature-computation schedule (#182)

- New `worker/lib/cohort-schedule.js`: `COHORT_SCHEDULE` defines a daily run (the #170 rule of seven daily snapshots) in four stages: `collect`, `curated_review`, `compute`, `publish`.
  - Every stage evaluates at one `as_of`. There is one attempt per input per tick, and nothing is carried forward as fresh.
  - Budgets are unset until measured.
- Helpers:
  - `planRun(manifest, tick)` builds the deterministic plan for one tick;
  - `scheduleProblems` checks that every manifest entry is scheduled exactly once and that the stages run in order;
  - `budgetFitsCadence` refuses a freshness budget shorter than a day.
- New doc: `docs/models/first-cohort-schedule.md`.
- New test: `test/cohort-schedule.mjs` (24/24). Its SUITES line is requested from S03.
- Not wired: the daily tick `17 3 * * *` would run it once S03 routes it. No collector is built.
