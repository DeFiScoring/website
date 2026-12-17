## Unreleased — Treasury and performance section CSV is formula-safe (#783, #784, #778)

- **Bug.** `rowsCsv` in `worker/lib/risk/pro-report-sections.js` wrote text
  cells as they were. A label starting with `=`, `+`, `-` or `@` would run as
  a spreadsheet formula, and a bare carriage return was not quoted.
- **Fix.** It now uses the shared #778 cell rule (`csvCell` in
  `assets/js/pro/export.js`): formula text is prefixed with `'`, decimals such
  as `-82` stay numeric, and comma, quote, CR and LF are quoted. Every Pro
  export now follows one rule.
- `test/risk-pro-report-sections.mjs`: 3 new checks, which fail on the old
  code.
