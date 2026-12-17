# R12-771 boundaries: synthetic-leverage/2 (DFS-20261218-S13)

- Revision: branch `claude/s13-r12-boundaries` from main `a0141620`. Synthetic fixtures only; no venue, no RPC, no production access.
- Module: `worker/lib/risk/synthetic-leverage.js` (`synthetic-leverage/1` → `/2`). Contract: `docs/data-contracts/risk-synthetic-leverage.md`.
- Command: `node test/risk-synthetic-leverage.mjs`

## Acceptance of #771 on main, re-executed

All four acceptance items of #771 have checks on main at `a0141620` (`risk-synthetic-leverage`, 16/16). I recomputed the figures by hand:

| Item | Hand computation | Observed |
|---|---|---|
| Transfer ceiling | 12,000 − max(5,000, 0.10 × 100,000) = 2,000; bill 3,000 − 2,000 = 1,000 short | 2,000; at least 1,000 |
| Retention change | 700 − 0.005 × 100,000 = +200; 700 − 0.008 × 100,000 = −100 | +200 → −100 |
| Funding stress | 10 × 2,000 × 0.001 × 5 = 100; margin 500 → 400 | 100; 400; 100 unavailable |
| PT loop | 100 + 70 = 170 units; 170 × 0.95 = 161.5 (`323/2`); debt 70; at face after expiry 170 − 70 = 100 | as stated |

## Defects found at the boundaries (reproduced on main)

| # | Input | Main `a0141620` | Version 2 |
|---|---|---|---|
| 1 | Balance `b1` as 12,000 (spot) and 9,000 (margin) | Ceiling **2,000**; with the rows reversed, **0** (order-dependent) | `conflicting_balance`, ceiling null, same in both orders; bill fully unmet |
| 2 | Funding rate −0.001/day | `unavailable_margin` **−100**; margin after funding 600 | 0 unavailable; margin stays 500; 100 reported as `funding_credit_unreconciled` |
| 3 | Funding 1,000 against margin 500 | Shortfall beyond the margin not reported as such (margin after −500) | 500 unavailable, margin after 0, `funding_uncovered` 500 |
| 4 | 10 long, 9 short at 2,000 | Inputs not accepted; `net_directional` hard-coded `"0"` | Net 2,000, gross 38,000, funding on 18,000 = 90 |
| 5 | A node with two collateral edges (60 + 40) | Follows the first edge and drops the second silently | `branch_not_traced` at the node with amount 100; `complete: false` |

## Tests

**Executed.** `node test/risk-synthetic-leverage.mjs`: 29/29 on this branch. The 13 new checks cover positive, negative and boundary cases, including equity exactly at the requirement, funding exactly equal to margin, and a release on the settlement day.

The same test file was also run against main's module: 19/29. The 10 failures are the defects above, plus one shape-only check, because main's output has no `state` field.

Full `npm test` on this branch: 354/354 suites, 18,562 checks. The independent oracle on `claude/s13-class-oracles` was also run against this module: every `transfer_ceiling` and `stress_matched` case agrees with it (`docs/validation/models/2026-12-18-s13-class-oracles.md`).

**Proposed, not executed.** A property test over random balance lists checking that the ceiling is invariant to permutation.

## Remaining exclusions

These are unchanged from the first record. Live venue statements, rulebooks, custodian terms and PT conversion paths are not connected. Fixture arithmetic supports no frequency estimate and no admission.
