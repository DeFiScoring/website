## Unreleased — The rank snapshot builder is on the schedule, switched off (#1704, #165)

- The builder from #1601 is now called every 30 minutes, with the ingestion
  trigger. It is off (`RANK_SNAPSHOT_JOB_ENABLED`), so each call is recorded as
  `skipped` and nothing is built or published.
- The admin health page and the weekly baseline show it as switched off, as they
  already did for ingestion, and not as a silent job.
