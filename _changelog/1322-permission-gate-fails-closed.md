## Unreleased — Permission gate denies missing or unrecognised field rights (#1322, #744)

- `distributionGate` now refuses a request when field rights are missing or
  empty, or when any field's decision is not exactly allow, redact, withhold
  or deny. Before, those requests went ahead.
- Tenant and plan checks still run first and reveal no field detail.

Nothing calls the gate yet, so no live behaviour changes.
