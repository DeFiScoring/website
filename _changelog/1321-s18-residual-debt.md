## Unreleased — Cohort study: regression checks for unknown residual debt (#1321)

Research study tooling only. Nothing in the product changes (#794).

- New checks confirm that a liquidation whose remaining debt is missing or
  malformed is reported as unknown, never as zero, and that unknown
  residuals are counted separately from observed zero.
