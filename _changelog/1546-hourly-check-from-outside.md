## Unreleased — An outside scheduler can start the hourly production check (#1546)

- The production check accepts `hourly: true` when it is started by hand or by
  an outside scheduler. Such a run counts as an hourly run and sends the
  completion ping (#573). A normal manual run still counts for nothing.
- New owner runbook: `docs/ops/runbook-hourly-attestation.md`.
