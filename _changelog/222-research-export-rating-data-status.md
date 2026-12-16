## Unreleased — Research export carries the #119 data status beside the rating lifecycle word (#222)

- `assets/js/research-export.js`: `rating.status` keeps the lifecycle word
  (`rated`, `partially_assessed`, `withheld`, …) and new fields
  `rating.data_status` / `rating.data_status_reason` carry the #119 v1 word:
  `rated` → `observed`; `partially_assessed` → `partial` with a score,
  `insufficient` without one; `withheld` and other words → `unavailable` with
  the rating's own withheld reason. The CSV carries both words (the
  `rating/overall/status` row's `status` column, and a new
  `rating/overall/data_status` row). Owner decision of 15 December 2026.
- `test/release-candidates.mjs` judges the withheld-rating contract on
  `rating.data_status`; the five dated `#222` exceptions in
  `test/fixtures/release-candidates/exceptions.json` (expiring 12 January
  2027) are deleted.
- `test/research-export.mjs`: six new checks (FLX, MIN, TBL26, a rated asset,
  synthetic partial/unknown words, every fixture rating in v1).
- `docs/data-status.md`: mapping rows and the research-export rule.
