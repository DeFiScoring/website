## Unreleased — Performance and synthetic leverage: wrong rates and unusable inputs refused (#771, #767)

- A money-weighted loss of 99.99% was reported as a gain of 99,900%, because the search returned its own limit. Rates are now searched over a wider range, and outside it none is given.
- A misspelt charge no longer adds to the result. A line or rebate listed twice is not counted twice.
- A missing or non-numeric settlement delay is refused. Before, it could show a late release as on time.
- Research modules only. No public route or page uses them.
