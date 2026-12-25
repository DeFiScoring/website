## Unreleased — Shared table checks run on every change; watchlist caps keep every digit (#535)

- `test/data-table.mjs` and `test/table-markup-baseline.mjs` now run in
  `npm test`, and `test/data-table-a11y.cjs` runs in the CI browser job. All
  three were in the repository but ran nowhere.
- The asset watchlist formats circulating cap with the shared table
  formatter instead of `toLocaleString`, which rounded the API's decimal
  string to three places. The watchlist suite checks that one asset's cap
  reads the same on the watchlist, the public index and the comparison.

The asset index, comparison, watchlists, saved views, portfolio exposure and
reviewer incident tables now render through the shared table module. They look
and behave as before, apart from the Rank and Coverage headings on the index,
which now line up with their numbers.

- One formatter for capitalization and coverage on the index and comparison.
- A static check stops these screens from building their own table markup again.
- The module's interactive half is a separate file, loaded only by the asset
  page. The breadcrumb script is now inline. No page budget was raised.
- On phones, tables that cannot be sorted no longer show an empty "Sort by"
  label: watchlists, saved views, the asset evidence table and the dependency
  explorer. The dependency explorer's browser suite follows the shared markup.
- The portfolio analysis screen uses the shared table formatter. It no longer
  has its own.
- An amount with one decimal shows two in every table: `$1,234.50`, not
  `$1,234.5`.
- Negative amounts use a true minus sign everywhere: `−$1,234.50`.
- Whole percentages on the portfolio screen drop the `.0`: `100%`, not
  `100.0%`.
