## Unreleased — Cohort storage: migration 0061 and the D1 cohort store (#1207)


For #198.
Nothing in the worker uses the store yet. Endpoint wiring is #110/#111.

- `migrations/0061_cohorts.sql` creates `cohorts` and `current_cohort`
  exactly as `COHORTS_SCHEMA` defines them. It is additive.
- New `worker/lib/cohorts-d1.js`. Promotion is one D1 transaction:
  - the pointer moves only from the version the caller read, and only to a
    row that became `promoted` in the same transaction;
  - a losing cohort is stored superseded;
  - promoted and superseded rows are never rewritten.
- The KV copy under `cohort:<dataset>:current` is rebuilt from the D1 row with
  identical bytes. Reads go through `readCachedCohort`, so a stale or
  unreadable copy is refused and D1 answers.
- `test/cohorts.mjs` now also runs the D1 checks (`node-sqlite` prerequisite).
