## Unreleased — Release decisions: Ethereum pilot record, UI release gate and per-product matrix (#832, #833, #834)

- **#832:** `scripts/validation/pilot-decision.mjs` writes `docs/decisions/ethereum-pilot-decision.json`. It covers 25 networks and two test scopes, the eight #712 lines with reviewer, blocker and reassess date, independent verification, unsupported claims and demand thresholds.
  - Unsigned means `not_yet_decidable`.
  - A `go` needs measured lines and independent verification.
  - No decision authorizes spending or launch.
- **#833:** `scripts/validation/ui-release-gate.mjs` writes `docs/validation/ui-release-gate.json`, seeded from the design coverage page for U001–U203.
  - Design-complete, implemented, tested and released are separate stages.
  - The gate fails on duplicate or missing IDs, ownerless routes, hidden primary actions, uncovered states and unreviewed exclusions.
  - Unrun widths and devices are listed explicitly, and a blocked row stops only its own capability.
- **#834:** `scripts/validation/release-matrix.mjs` writes `docs/decisions/release-matrix.json`. Each product and cohort has independent gate approvals, an off switch and a rollback target. It runs the two exercises from the issue and keeps untested, failed and withdrawn distinct.
- New suite `test/risk-release-gates.mjs` (65 checks).
