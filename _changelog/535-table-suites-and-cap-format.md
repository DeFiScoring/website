## Unreleased — Shared table checks run on every change; watchlist caps keep every digit (#535)

- `test/data-table.mjs` and `test/table-markup-baseline.mjs` now run in
  `npm test`, and `test/data-table-a11y.cjs` runs in the CI browser job. All
  three were in the repository but ran nowhere.
- The asset watchlist formats circulating cap with the shared table
  formatter instead of `toLocaleString`, which rounded the API's decimal
  string to three places. The watchlist suite checks that one asset's cap
  reads the same on the watchlist, the public index and the comparison.
