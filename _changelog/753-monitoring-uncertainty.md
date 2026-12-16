## Unreleased — Coverage reconciliation: monitoring uncertainty, scrubbed diagnostics (#753)

- `worker/lib/reliability/coverage-reconcile.js` 1.1.0 marks results
  `uncertain` within two evaluation intervals of failures, zero rows or
  suppressed logs, documents the whole-platform blind spot (#573), samples
  diagnostic rows without touching business totals, scrubs rows to an attribute
  allowlist, and applies retention.
- The error-budget replay is checked transition by transition against an
  independent cumulative calculation.
