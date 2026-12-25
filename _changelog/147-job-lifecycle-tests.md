## Unreleased — Job-level failure and rollback evidence (#147, #142, #144, #145)

- `test/job-matrix.mjs`: through the real re-score job, a transient failure
  recovers once the provider does (item back to `succeeded`, never parked), and a
  permanent one parks on its third consecutive failure, is never claimed again,
  stores no score and shows in job lag.
- `test/scheduled-runs.mjs`: with the job-state tables dropped, all four crons
  still run through `scheduled()` and re-score falls back to the legacy selector.
- `test/ingest.mjs`: a broken wallet re-score in the same instant leaves the
  ingestion outcome and its staging rows unchanged.
- `test/approval-cursor.mjs`: through `scanAlertRules`, a lost KV copy resumes
  the approval scan from the D1 cursor, not the chain tip.
- `test/job-matrix.mjs` now runs backfill against every fault kind, and checks
  that an alert rule whose price could not be read fires on the first scan after
  the provider recovers.
