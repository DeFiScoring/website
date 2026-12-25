## Unreleased — The database snapshot a deploy needs can be taken again (#1622, #550, #82)

- `DUMP_SQL.columns` in `scripts/schema-readiness.mjs` skips D1's internal
  `_cf_*` tables. D1 refused the query on production, so the evidence that
  every deploy requires could not be produced.
- Runbook A lists the files pending now, says when to stop merging, records a
  local rehearsal, adds an optional rehearsal on a throwaway database, and no
  longer answers a failed migration with a restore of the whole database.
- The site build skips `release/`. Committing the evidence stopped the build,
  so every deploy would have failed.
