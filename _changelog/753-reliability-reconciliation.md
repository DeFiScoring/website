## Unreleased — Reliability reconciliation for incomplete telemetry (#753, #754, #755, #756, #757, #758, #759)

Offline modules and suites. Missing telemetry does not raise the reported
service level. Cached and historical reads follow the current publication
authority. A restored timeline is fenced by generation. Mixed-version jobs
apply once or are held. The alert scanner claims a row before it sends.
Live reads keep a frozen envelope while replay is saturated. A seeded
ranking journey fails release evidence on its own hold reason.

Also recorded: the simulated enrollment walk in
`docs/ops/enrollment-rehearsal.md` (#214), and the Cloudflare limits read
into the connector design (#207). The independent security review is still
open. No production setting, secret, or route changed.

Coverage reconciliation: monitoring uncertainty, scrubbed diagnostics (#753)

- `worker/lib/reliability/coverage-reconcile.js` 1.1.0 marks results
  `uncertain` within two evaluation intervals of failures, zero rows or
  suppressed logs, documents the whole-platform blind spot (#573), samples
  diagnostic rows without touching business totals, scrubs rows to an attribute
  allowlist, and applies retention.
- The error-budget replay is checked transition by transition against an
  independent cumulative calculation.

Expected runs on the served health view (#753)

- Each enabled job in `GET /api/admin/health` has `slots`: how many expected
  runs of the last 24 hours were satisfied, failed or missing, and the oldest
  one still due. A missed run stays visible after the next one succeeds.
- Ingestion reads `disabled` while `INGEST_ENABLED` is not `1`. With nothing
  due it adds no warning.
- The admin health page shows missed and failed runs of the last 24 hours for
  each job. A job without that data shows a dash, not zero.
