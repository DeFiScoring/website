# R1 (#760): wallet regression DS-37–40, validation record

- Base revision: main `cabd152a`; branch `claude/gallant-clarke-365o9k-risk`.
- Inputs: synthetic only (`0x…` test wallets, local workerd/Miniflare, outbound fetch answered 503, no RPC).
- Model versions: old = `SCORE_MODEL_VERSION` `2026.11` on main (unchanged scoring); proposed = same score model plus persistence rule `scan-scope/1` and display helpers `wallet-completeness/1`. Score arithmetic is unchanged; only *which* results are stored differs. Prior snapshots are untouched: no migration, and no rows are rewritten.

## Before/after replay (redacted)
| Case | Before (main cabd152a) | After |
|---|---|---|
| complete scan → `&chains=ethereum` scan: history rows | 1 → 2 (FAIL) | 1 → 1 |
| rescore watermark `MAX(computed_at)` | advanced (FAIL) | unchanged |
| default badge | unchanged | unchanged |
| filtered output carries scope + own time | absent (FAIL) | `scan_scope.complete=false, scanned_at` |
| interrupted (inputs fail) scan | not checked; output unmarked (FAIL) | not persisted, `excluded_from_history:["input_failed"]` |

Raw before-output: `R1-760-before-main-cabd152a.txt` (2/9). After: `node test/risk-scan-scope.mjs` gives 9/9.

## Pure cases (`node test/risk-wallet-completeness.mjs`, 17/17)
- 1 active LP + 19 unchecked → active 1, unknown 19, closed 0. 20 closed of 21 → unassessed 1.
- >80% on a total of 100,000: 80,040 and 80,060 trigger; 80,000 does not. 79,996 (shown as 80.00%) does not, and 80,004 (shown as 80.00%) does. Both summation orders agree.
- 4,000 + 3,000 + 3,000 on ethereum, arbitrum and optimism under one verified claim → a single group at 10000/10000 = 100%. Three rows and two bridges are kept. A shared ticker alone gives two groups; an unverified claim does not merge.

## Side effect
`test/causal-outage.mjs` relied on a `&chains=ethereum` scan being persisted. Its fixture now uses the default scope, since only Ethereum holds data in that fixture (76/76).

## Remaining exclusions
- Canonical identity and typed completeness from #149, #174 and #745 are still open. `countPositions` and `underlyingConcentration` are pure helpers awaiting those producers, and the live scorer does not call them yet.
- Claim verification itself is an input here (`claim_verified`) and is not established by this module.
- No creditworthiness claim is made from this test.
