## Unreleased — Treasury and performance sections in Pro report exports (#783, #784)

These sections sit behind `pro_reports`, which stays off. Everything runs on simulated data, in the browser. Nothing is uploaded.

- A frozen treasury cash-coverage schedule (#783) or performance attribution bridge (#784) can now be added to a personal Pro report. It is printed, and exported as CSV and JSON, through the same local export as the rest of the report. Every bill amount, covered amount, shortfall range, bridge line and LP figure appears once, with its cutoffs, evidence, exclusions and section hash. A correction names the section it replaces.
- The time-weighted return keeps its exact value, for example 2/25, labelled "exactly +8%". It is never written in the money column.
- Fix: a report shown in another currency or unit no longer relabels attached figures in CSV. Attached rows keep their own currency at unit 1, and print says so. Before, a USD 80,000 row in a EUR, unit-1000 report read as 80 million EUR.
- Short numbers in attached print tables no longer wrap mid-value.

- **Bug.** `rowsCsv` in `worker/lib/risk/pro-report-sections.js` wrote text
  cells as they were. A label starting with `=`, `+`, `-` or `@` would run as
  a spreadsheet formula, and a bare carriage return was not quoted.
- **Fix.** It now uses the shared #778 cell rule (`csvCell` in
  `assets/js/pro/export.js`): formula text is prefixed with `'`, decimals such
  as `-82` stay numeric, and comma, quote, CR and LF are quoted. Every Pro
  export now follows one rule.
- `test/risk-pro-report-sections.mjs`: 3 new checks, which fail on the old
  code.
- A receipt with an unreadable bank credit date no longer counts as settled cash. A source with an unreadable date, amount or fee, or in another currency, pays nothing and is listed as excluded.
- A bill with no readable due date or amount stops the calculation and is named.
- Report section access is refused when the expiry date, the evidence date or the clock cannot be read.
- New route `POST /api/v1/report-sections`, off unless `REPORT_SECTIONS_ENABLED` is `"true"`. A signed-in Pro user states bills or cash flows and gets the frozen section back as JSON or CSV. Free, expired, stale and malformed requests are refused. Nothing is stored.
