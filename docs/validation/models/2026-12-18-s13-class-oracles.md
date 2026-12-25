# Calculation oracle record (DFS-20261218-S13, 2026-12-18)

- Revision: branch `claude/s13-class-oracles` from main `a0141620`; `pegFeatures` and NAV age added after merging main `2e6340fa`. Synthetic and seeded random inputs only; no network, RPC, provider or production access.
- Spec: `docs/models/oracles.md`. Oracle: `scripts/oracle/class_oracle.py` (Python 3.13, standard library). Harness: `test/class-oracle.mjs`. Register: `test/fixtures/class-oracle/known-divergences.json`.
- Command: `node test/class-oracle.mjs` (needs `python3`).
- Scope: implementation evidence for 25 numeric functions in the library, covering #177, #187, #188, #189, #190 (NAV age only), #191, #192 and #771. This is **not** validation against outcomes: cards still say "Not yet validated against outcomes", thresholds stay null, and no model is promoted.
- Google Drive research could not be consulted from this session (no Drive connector). Nothing here relies on it.

## Executed: default run (seed 20261218, 40 random cases per function)

```
PASS  oracle: python3 ran and answered every case
PASS  oracle: no oracle errors
PASS  cases: 1113 (fixed and 40 seeded random per function, seed 20261218) across 25 functions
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
PASS  nav_age: library agrees with the oracle on 54/55 (1 registered divergence)
PASS  nft_holder_concentration: library agrees with the oracle on 42/42
PASS  operator_concentration: library agrees with the oracle on 42/42
PASS  outage_hours: library agrees with the oracle on 42/44 (2 registered divergences)
PASS  peg_features: library agrees with the oracle on 46/55 (9 registered divergences)
PASS  realized_volatility: library agrees with the oracle on 43/43
PASS  reserve_evidence: library agrees with the oracle on 45/45
PASS  retention_buffer: library agrees with the oracle on 43/43
PASS  stress_matched: library agrees with the oracle on 34/44 (10 registered divergences)
PASS  top_n_share: library agrees with the oracle on 46/46
PASS  transfer_ceiling: library agrees with the oracle on 42/43 (1 registered divergence)
PASS  unlocked_between: library agrees with the oracle on 43/43
PASS  unobserved_hours: library agrees with the oracle on 42/42
PASS  wash_filter: library agrees with the oracle on 42/42
PASS  register: every registered divergence still diverges on at least one case (remove an entry once its fix merges)
PASS  register: every entry names a known condition, a reason, its issue and what resolves it
NOTE  registered divergence outage_hours / overlapping_reports_same_kind: 2 case(s); #187; resolved by #704 (S08: per-kind interval union in outageHours)
NOTE  registered divergence transfer_ceiling / one_balance_id_two_amounts: 1 case(s); #771; resolved by claude/s13-r12-boundaries (synthetic-leverage/2)
NOTE  registered divergence stress_matched / funding_exceeds_margin: 8 case(s); #771; resolved by claude/s13-r12-boundaries (synthetic-leverage/2)
NOTE  registered divergence stress_matched / favourable_funding: 1 case(s); #771; resolved by claude/s13-r12-boundaries (synthetic-leverage/2)
NOTE  registered divergence stress_matched / unmatched_legs: 1 case(s); #771; resolved by claude/s13-r12-boundaries (synthetic-leverage/2)
NOTE  registered divergence peg_features / fields:episodes[*].unobserved_seconds,episodes[*].recovery_bound: 6 case(s); #189; resolved by #189 (fix not yet proposed; the rule is pegFeatures step 7 in docs/models/oracles.md)
NOTE  registered divergence peg_features / venue_spread_at_limit: 2 case(s); #189; resolved by #189 (round the spread as max_deviation is rounded)
NOTE  registered divergence peg_features / mixed_timestamp_spellings: 1 case(s); #189; resolved by #189 (group by parsed instant)
NOTE  registered divergence nav_age / nav_age_within_display_rounding_of_limit: 1 case(s); #190; resolved by #190 (compare the unrounded age; keep rounding for display)
PASS  cases: every function has a negative or boundary case
31/31 passed
```

## Executed: wider sweeps

| Seed | Random cases per function | Cases | Result |
|---|---|---|---|
| 1 | 400 | about 10,000 | 31/31: only registered conditions differ |
| 2 | 400 | about 10,000 | 31/31 |
| 3 | 400 | about 10,000 | 31/31 |

`pegFeatures` at 400 random cases: registered differences in 72, 60 and 68 of 415 cases for seeds 1, 2 and 3. Most are gap attribution (63, 53, 57); the rest are spreads at the limit (8, 6, 10) and the fixed mixed-spelling case. NAV age: 414/415 for each seed (the fixed rounding case); random NAV ages rarely fall within 7 minutes of a limit.

Command: `ORACLE_SEED=<n> ORACLE_RANDOM_PER_FN=400 node test/class-oracle.mjs`.

## Executed: does the harness detect errors?

Each mutation below was made in the working tree, the harness was run, and the change was reverted.

| Mutation | Caught by |
|---|---|
| `maxDrawdown` updates the peak on `>=` (latest peak instead of earliest) | `max_drawdown`: 40/45 (peak index differs) |
| `exitCostConstantProduct` ignores the fee | `exit_cost_constant_product`: 16/43 |
| `attributeExposure` stops de-duplicating observation keys (double counting) | `attribute_exposure`: 38/51 |
| `pegFeatures` counts a deviation exactly at tolerance as beyond it (`>=`) | `peg_features`: 45/55 (`boundary-deviation-exactly-at-tolerance`) |
| NAV abstention limit inclusive (`>=`) | `nav_age`: 53/55 (`boundary-age-equals-abstention-limit`) |
| NAV disclosed bound ignores the publication lag | `nav_age`: 53/55 (`boundary-age-equals-disclosed-bound`) |

## Executed: the #771 fix branch under the oracle

With `worker/lib/risk/synthetic-leverage.js` from `claude/s13-r12-boundaries` (#977) (`synthetic-leverage/2`), every `transfer_ceiling` and `stress_matched` case agrees with the oracle. As intended, the run fails only the stale-register check, because the four #771 entries no longer differ.

**Merge order.** This merge is the later one, so those four #771 entries are dropped from the register here.

## Executed: the #189 and #190 fixes

`pegFeatures` and NAV age now follow the oracle. The four register entries for those defects are removed, and so are the four #771 entries whose fix is already on main. A later run no longer lists them as registered divergences. The default-run log above is the earlier run, before either removal.

## Divergences found

| Defect | Issue | Evidence | Fix |
|---|---|---|---|
| `outageHours` sums overlapping or duplicate reports. A 4 h halt reported twice counts 8 h; halts of 0–4 h and 2–6 h count 8 h instead of 6 h. | #187 | `outage_hours/duplicate-report`, `outage_hours/overlapping-reports` | #704 (S08), not merged |
| `transferCeiling` depends on input order when one balance id has two amounts | #771 | `transfer_ceiling/neg-conflicting-balance` | `claude/s13-r12-boundaries` |
| `stressMatched`: negative margin after funding; favourable funding credited; legs not read | #771 | 10 `stress_matched` cases (8 random, all with funding > margin) | `claude/s13-r12-boundaries` |
| `pegFeatures` credits gap time to the wrong episode. The gap after an episode's first observation is counted nowhere, and the gap after its recovery observation is counted in it. A depeg with 50 unobserved minutes reports `unobserved_seconds: 0` and an exact recovery time; a fully observed episode followed by a gap is marked `recovery_bound: "upper"`. | #189 | `peg_features/gap-inside-episode`, `peg_features/gap-after-recovery`, 4 random | #1022 |
| `pegFeatures` compares the venue spread in binary floats: 1.1 and 1.0 against a 0.1 limit is conflicting | #189 | `peg_features/boundary-spread-exactly-at-limit`, 1 random | #1022 |
| `pegFeatures` groups points by timestamp string, so `…00Z` and `…00.000Z` are two instants | #189 | `peg_features/mixed-timestamp-spellings` | #1022 |
| `evaluateRwa` rounds NAV age to 2 dp before the limit checks: 3 days 5 minutes against a 3-day confidence limit raises no note | #190 | `nav_age/boundary-just-past-confidence-limit-by-minutes` | #1022 |

## Other checks executed on this branch

| Check | Result | Note |
|---|---|---|
| Full `npm test` (after merging main `2e6340fa`, with the new oracles) | 356/356 suites, 18,702 checks | `class-oracle` is deferred, so it is not in this count |
| `test-manifest` | 25/25 | |
| `class-gate` | 56/56 | Cards edited |
| `class-stablecoin` | 94/94 | |
| `class-rwa` | 92/92 | |
| `claims` | 176/176 | |
| `class-acceptance` | 79/79 | |
| `common-dimensions` | 61/61 | |
| `claims-register` | 38/40 | The same 2 failures on main `a0141620`, in `_changelog/` files this branch does not touch |

## Proposed, not executed

- Oracles for:
  - network-profile inheritance;
  - `tracePtLoop`.
  See "Not covered" in the spec.
- Card decisions on #190: whether a `valuation_at` after as-of is an error or fresh, and whether a conflicting NAV still shows `nav_total`. The oracle does not test either. (Decided 2026-12-23: insufficient, and withheld. Both are now tested.)
- Session 01 to confirm the tolerance policy. Session 02 to decide whether the oracle result is quoted in the #527 implementation check.
- A runner line (S03) so the oracle runs in `npm test`. Until then it is a deferred manifest entry.

## Remaining exclusions

- Recorded or live data is not used. Agreement on synthetic inputs says nothing about data quality or outcomes.
- The oracle's definitions are this session's reading of the cards and specs. A reviewer should check them against the cards independently, which is the #527 conceptual-soundness step.
