# Calculation oracle record (DFS-20261218-S13, 2026-12-18)

- Revision: branch `claude/s13-class-oracles` from main `a0141620`. Synthetic and seeded random inputs only; no network, RPC, provider or production access.
- Spec: `docs/models/oracles.md`. Oracle: `scripts/oracle/class_oracle.py` (Python 3.13, standard library). Harness: `test/class-oracle.mjs`. Register: `test/fixtures/class-oracle/known-divergences.json`.
- Command: `node test/class-oracle.mjs` (needs `python3`).
- Scope: implementation evidence for 23 numeric functions in the library, covering #177, #187, #188, #189, #191, #192 and #771. This is **not** validation against outcomes: cards still say "Not yet validated against outcomes", thresholds stay null, and no model is promoted.
- Google Drive research could not be consulted from this session (no Drive connector). Nothing here relies on it.

## Executed: default run (seed 20261218, 40 random cases per function)

```
PASS  cases: 1003 (fixed and 40 seeded random per function, seed 20261218) across 23 functions
PASS  attribute_exposure: library agrees with the oracle on 51/51
PASS  bid_depth: library agrees with the oracle on 42/42
PASS  cohort_supply: library agrees with the oracle on 42/42
PASS  collateral_feature: library agrees with the oracle on 43/43
PASS  depeg_feature: library agrees with the oracle on 43/43
PASS  exit_cost_constant_product: library agrees with the oracle on 43/43
PASS  exit_cost_order_book: library agrees with the oracle on 47/47
PASS  loop_leverage: library agrees with the oracle on 44/44
PASS  max_drawdown: library agrees with the oracle on 45/45
PASS  max_peg_deviation: library agrees with the oracle on 42/42
PASS  native_top_share: library agrees with the oracle on 42/42
PASS  nft_holder_concentration: library agrees with the oracle on 42/42
PASS  operator_concentration: library agrees with the oracle on 42/42
PASS  outage_hours: library agrees with the oracle on 42/44 (2 registered divergences)
PASS  realized_volatility: library agrees with the oracle on 43/43
PASS  reserve_evidence: library agrees with the oracle on 45/45
PASS  retention_buffer: library agrees with the oracle on 43/43
PASS  stress_matched: library agrees with the oracle on 34/44 (10 registered divergences)
PASS  top_n_share: library agrees with the oracle on 46/46
PASS  transfer_ceiling: library agrees with the oracle on 42/43 (1 registered divergence)
PASS  unlocked_between: library agrees with the oracle on 43/43
PASS  unobserved_hours: library agrees with the oracle on 42/42
PASS  wash_filter: library agrees with the oracle on 42/42
NOTE  registered divergence outage_hours / overlapping_reports_same_kind: 2 case(s); #187; resolved by #704 (S08: per-kind interval union in outageHours)
NOTE  registered divergence transfer_ceiling / one_balance_id_two_amounts: 1 case(s); #771; resolved by claude/s13-r12-boundaries (synthetic-leverage/2)
NOTE  registered divergence stress_matched / funding_exceeds_margin: 8 case(s); #771; resolved by claude/s13-r12-boundaries (synthetic-leverage/2)
NOTE  registered divergence stress_matched / favourable_funding: 1 case(s); #771; resolved by claude/s13-r12-boundaries (synthetic-leverage/2)
NOTE  registered divergence stress_matched / unmatched_legs: 1 case(s); #771; resolved by claude/s13-r12-boundaries (synthetic-leverage/2)
PASS  cases: every function has a negative or boundary case
29/29 passed
```

## Executed: wider sweeps

| Seed | Random cases per function | Cases | Result |
|---|---|---|---|
| 1 | 400 | about 9,200 | 29/29: only registered conditions differ |
| 2 | 400 | about 9,200 | 29/29 |
| 3 | 400 | about 9,200 | 29/29 |

Command: `ORACLE_SEED=<n> ORACLE_RANDOM_PER_FN=400 node test/class-oracle.mjs`.

## Executed: does the harness detect errors?

Each mutation below was made in the working tree, the harness was run, and the change was reverted.

| Mutation | Caught by |
|---|---|
| `maxDrawdown` updates the peak on `>=` (latest peak instead of earliest) | `max_drawdown`: 40/45 (peak index differs) |
| `exitCostConstantProduct` ignores the fee | `exit_cost_constant_product`: 16/43 |
| `attributeExposure` stops de-duplicating observation keys (double counting) | `attribute_exposure`: 38/51 |

## Executed: the #771 fix branch under the oracle

With `worker/lib/risk/synthetic-leverage.js` from `claude/s13-r12-boundaries` (#977) (`synthetic-leverage/2`), every `transfer_ceiling` and `stress_matched` case agrees with the oracle. As intended, the run fails only the stale-register check, because the four #771 entries no longer differ.

**Merge order.** Whichever of the two branches merges second must drop those four entries from the register.

## Divergences found

| Defect | Issue | Evidence | Fix |
|---|---|---|---|
| `outageHours` sums overlapping or duplicate reports. A 4 h halt reported twice counts 8 h; halts of 0–4 h and 2–6 h count 8 h instead of 6 h. | #187 | `outage_hours/duplicate-report`, `outage_hours/overlapping-reports` | #704 (S08), not merged |
| `transferCeiling` depends on input order when one balance id has two amounts | #771 | `transfer_ceiling/neg-conflicting-balance` | `claude/s13-r12-boundaries` |
| `stressMatched`: negative margin after funding; favourable funding credited; legs not read | #771 | 10 `stress_matched` cases (8 random, all with funding > margin) | `claude/s13-r12-boundaries` |

## Other checks executed on this branch

| Check | Result | Note |
|---|---|---|
| Full `npm test` | 354/354 suites, 18,549 checks | `class-oracle` is deferred, so it is not in this count |
| `test-manifest` | 25/25 | |
| `class-gate` | 56/56 | Cards edited |
| `claims` | 176/176 | |
| `class-acceptance` | 79/79 | |
| `common-dimensions` | 61/61 | |
| `claims-register` | 38/40 | The same 2 failures on main `a0141620`, in `_changelog/` files this branch does not touch |

## Proposed, not executed

- Oracles for:
  - `pegFeatures` (stablecoin peg depth and time beyond tolerance, with gaps);
  - RWA NAV age against disclosed frequency;
  - network-profile inheritance;
  - `tracePtLoop`.
  See "Not covered" in the spec.
- Session 01 to confirm the tolerance policy. Session 02 to decide whether the oracle result is quoted in the #527 implementation check.
- A runner line (S03) so the oracle runs in `npm test`. Until then it is a deferred manifest entry.

## Remaining exclusions

- Recorded or live data is not used. Agreement on synthetic inputs says nothing about data quality or outcomes.
- The oracle's definitions are this session's reading of the cards and specs. A reviewer should check them against the cards independently, which is the #527 conceptual-soundness step.
