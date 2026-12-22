# Session 17 — isolated loan arithmetic fixture verification (#850)

Scope: deterministic local loan calculation. No protocol source admission, model promotion, live chain reads, account writes, production or UI changes.

## Reproduction

Nine added assertions in `test/loan-health.mjs` compare the original implementation with the proposed change. Original: 26 pass, 9 fail. Proposed: 35 pass, 0 fail.

| Synthetic case | Expected |
| --- | --- |
| Collateral/debt ratio just above one, but displayed as 1.0000 | Healthy, not at threshold |
| Two breached scopes displaying the same rounded health factor | Worst-first ordering uses exact fixed-point ratio |
| Two debt amounts of 0.004 | Aggregate known and breached debt round once to 0.01 |
| Two collateral exposures of 0.004 | Aggregate gross exposure rounds once to 0.01 |
| Negative value, threshold outside [0,1] | Unknown loan state; independently known debt retained |
| Invalid shock or shock below -100% | Unknown state without throwing or inferring safety |

The existing 1.25 and 0.80 isolated account fixture, 400 deficit, 15% shock, wrapper deduplication and API/mobile/export row parity remain passing. The existing 18-decimal fixed-point arithmetic is retained; only state/rank comparison and aggregate display rounding are changed.

## Local checks

Node 24.24.0 with repository network guard, isolated from the other S17 patches.

| Suite | Result |
| --- | --- |
| loan-health | 35/35 |
| model-compare | 32/32 |
| pro-acceptance | 117/117 |
| portfolio-usage-residual | 82/82, 14 not run |
| s18-pro-report-oracle | 79/79 |
| portfolio-measures | 44/44 |
| integration-pi-s36 | 39 pass, 9 gaps |
| e2e-portfolios | 89/90, 8 gaps |
| e2e-evidence-reports | 76/77, 10 gaps |

The end-to-end failures and documented gaps are reproduced from the original implementation. No production qualification is claimed. The valued-position adapter and observation coverage propagation still require integrated source evidence (#847/#791); #833 phone/desktop and reflow evidence remains outstanding. #850 stays open.
