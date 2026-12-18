# Test record: Risk R3 (#762), liquidation journal

- Revision: branch `claude/gallant-clarke-365o9k-risk`, base `main` @ `cabd152a`. Synthetic fixture, no RPC.
- Command: `node test/risk-liquidation-journal.mjs` gives 29/29. Every figure is compared exactly with an independent reference written in the test with plain BigInt fraction pairs, sharing no code with the module.

| Expected (issue) | Observed |
|---|---|
| HF starts 0.90 | `9/10` |
| repay 400 → 4.8 to liquidator, 4/45 to treasury | `24/5`, `4/45` |
| leaves 46/9 collateral, 400 debt; HF 0.92 | `46/9`, `400`, `23/25` |
| sell 4.8 into 100 × 9,000 → 54,000/131 | `54000/131` |
| gas 10 admitted, gas 15 rejected without mutation | profit `290/131` > 0; gas 15 → `unprofitable`, pool unchanged |
| second forced sale ≈ 788.321168 total | `788.321168` (exact fraction equal to reference) |
| replay cannot debit twice | `duplicate`, journal unchanged |
| missing version / depth withholds the figure | `rule_version_missing` / `depth_missing` |

Failure cases covered: repay above the close factor, infeasible sale leaving
the repayment unsettled, a recognized deficit when collateral is short, and
raw-unit rounding of 4/45 (the remainder stays below one raw unit and visible).

Remaining exclusions: a single market and a toy constant-product venue; no
fee, funding or participation model beyond the positive-profit rule; nothing
from #509 is admitted as a deployment. No price forecast or execution path.
