## Unreleased — RWA research charts have a text summary and a data table (#137)

- The remaining script-drawn charts (custody, issuer, legal, liquidity, oracle,
  yield and the RWA market chart) and the score page trend now have a summary
  sentence and a "View data" table built from the plotted values. When the chart
  library is blocked or fails, the table opens in place of an empty box.
- Seven RWA pages never loaded the chart library, so the market chart was an
  empty box on the asset score page. They load it now.
