## Unreleased — The table markup check also reads subfolders (#1610, #535)

- `test/table-markup-baseline.mjs` read only the top level of `assets/js`, so a
  hand-built table in `assets/js/pro/` was never counted. It now reads every
  subfolder. The ten scripts it finds there enter the baseline at the counts
  they have today, and may only go down.
- No page changes.
