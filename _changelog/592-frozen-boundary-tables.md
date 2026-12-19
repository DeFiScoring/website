## Unreleased — Published boundary tables are frozen (#592)

- `worker/lib/model-registry.js`: `BOUNDARY_TABLE_SHA256` records the sha256
  of each published table in `test/fixtures/score-boundaries.json`
  (`score_model` 2026.11, `freshness_registry` 1, `alert_state` 1), hashed as
  canonical JSON with comment keys removed. `boundaryTableHash()` computes it.
  - The map is kept apart from the parameter documents, so the registered
    versions' `params_hash` values do not change.
- `test/score-boundaries.mjs` fails when:
  - a recorded table changes;
  - a recorded version loses its table;
  - a version older than the code's current one has no recorded hash.
  - Before: a row edit that kept `row_counts`, such as 579 → 578 "poor",
    passed every suite.
- `scripts/score-mutants.mjs` and `test/score-mutants.mjs` link the installed
  `node_modules` into their temporary copies, because the boundary suite now
  imports the registry. The survival self-test records its weakened table's
  hash in its own copy.
- `docs/models/change-control.md`: the "content of an existing version's
  table" limit is closed.
