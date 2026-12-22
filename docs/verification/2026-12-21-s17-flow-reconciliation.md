# Session 17 — receipt integrity and economic route lineage (#849, #852)

Pure fixture follow-up. No production data, transaction execution, live chain source or route activation.

## Reproduction

The nine new synthetic assertions were run against unchanged and proposed `worker/lib/flow-reconcile.js`. Original: 31 pass / 9 fail. Proposed: 40 pass / 0 fail.

| Fixture | Expected |
| --- | --- |
| Same event identity, different amount or malformed copy | Quarantine conflict; no capital contribution; no arrival-order preference |
| Same hexadecimal transaction hash under different letter case | Count the receipt once |
| Route label reused across transaction or chain | Quarantine rather than combine unrelated member input and output |
| Missing intermediate trace or route identity | No confirmed economic transaction |
| Unsupported fixed-point precision or negative received quantity | Quarantine, not a contribution or artificial fee |
| Invalid or negative external capital flow | Typed refusal; no P&L |

Existing exact duplicate, delegated repayment, fee, 200-unit user input / 399.50 venue detail, branch replacement and 17.40 / 15.20 P&L examples still pass.

## Local evidence

Node 24.24.0 with repository network guard. This was tested with the original cutoff and model implementations to isolate the patch.

| Suite | Result |
| --- | --- |
| flow-reconcile | 40/40 |
| pro-acceptance | 117/117 |
| portfolio-usage-residual | 82/82, 14 not run |
| s18-pro-report-oracle | 79/79 |
| pro-product | 148/148 |
| e2e-portfolios | 89/90, 8 gaps |
| e2e-evidence-reports | 76/77, 10 gaps |

The two end-to-end failures and gaps are unchanged from the original implementation. No claim of full CI or production qualification.

## Remaining limits

This conservative route rule requires one transaction on one chain, so route labels that span transaction boundaries are not treated as a confirmed swap. Bridge and other multi-transaction economic lineage require an admitted source and explicit links. The existing caller supplies a membership set; historical per-movement effective/known-time membership, beneficiary metadata, real receipt coverage and UI/device results still require integration. #767 and #833 remain independent acceptance gates. No economic history, account data, migrations or existing persisted records have been changed. #849 and #852 stay open.
