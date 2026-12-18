# Lending liquidation and bad-debt simulation: specification and reference case

Status: research draft (#509, parent #116; entry gates from #516). This page builds nothing for production, recommends no protocol parameter and publishes no figure. Its one reference case is **synthetic**: every market, position, price and depth level below is invented and describes no real protocol or asset.

- Reference code: [`validation/lib/liquidation-reference.js`](../../validation/lib/liquidation-reference.js). It is offline research tooling, with exact rational arithmetic, no random draws and no network.
- Checks: [`test/validation-advanced-entry.mjs`](../../test/validation-advanced-entry.mjs), the "lending liquidation reference case" section.
- Entry gates: the `lending_liquidation` row in [`advanced-model-entry.json`](advanced-model-entry.json) ([page](advanced-model-entry.md)).

## Scope

**Question.** For one lending market, does a path-dependent replay of liquidations against available depth explain recorded shortfalls better than the existing single-step calculation? That calculation is the oracle-interruption template in [`worker/lib/scenarios.js`](../../worker/lib/scenarios.js). It recomputes health factors once, at the shocked price, and counts breaches.

**In scope.** These are research deliverables only:
- this specification;
- the deterministic reference case;
- the replay design;
- the data inventory;
- the entry conditions as checks.

**Out of scope:**
- building or hosting a simulator;
- any service outside Cloudflare-hosted jobs;
- parameter recommendations to protocols;
- cross-protocol contagion;
- user-facing pages.

### Actors

| Actor | Role in the model | Status |
| :--- | :--- | :--- |
| Borrowers | Hold collateral and debt. Passive: no top-ups or repayments during the run. | assumed |
| Liquidators and keepers | Liquidate an eligible position only when the sale proceeds, less the gas and inclusion cost, cover the repaid debt. | assumed (liquidator behaviour is unverified, #509) |
| Liquidity providers | Bids at a depth ladder. Not replenished within the run. | assumed |
| Reserve | Absorbs the shortfall first. The rest is bad debt. | assumed |
| Oracle | Reports the market price with a delay of a whole number of steps. | assumed |

### Per-step state

- the market price `p_t`;
- the oracle price `o_t = p_{max(0, t − delay)}`;
- each position's collateral, debt and health factor `HF = collateral · o_t · LT / debt`;
- the remaining depth at each ladder level;
- each attempt (executed, `depth_exhausted` or `unprofitable`);
- the shortfall and bad debt at the end.

## Inputs

Each input is tagged **observed** (a source contract exists and is collected today), **assumed** (a stated modelling choice) or **unavailable** (not collected today).

| Input | Unit | Source contract | Tag |
| :--- | :--- | :--- | :--- |
| Collateral price path | debt-asset units per collateral unit, per step | `pit-archive/1` price observations through the as-of view (#245). Recorded paths for episodes do not exist yet. | unavailable for replay; synthetic in the reference |
| Oracle price and update delay | steps | None. Oracle feeds are named per position in the #231 template, but their update times are not collected. | unavailable; assumed in the reference |
| Positions (collateral, debt) per borrower, market-wide | asset units | Not collected today. Portfolio scans read positions only for a scanned wallet (`worker/lib/providers.js`, `worker/lib/morpho.js`). Primary sources exist at schema level (#509 evidence), but publishing rights are NOT FOUND. | unavailable; proposed register row `position-level-lending-data` |
| Liquidation threshold (LT) | ratio | Per position in the #231 template input (`lending.liquidation_threshold`), from the scanned position | observed per scanned position only |
| Close factor, liquidation bonus, supply and borrow caps, reserve factor | ratio | Not collected today | unavailable; assumed in the reference |
| Depth ladder for each collateral asset | collateral units at a price fraction | #177 `liquidityAtLadder` (`worker/lib/common-dimensions.js`) defines the contract. No collector exists for collateral assets. | unavailable; synthetic in the reference |
| Gas and inclusion cost per liquidation | debt-asset units | Not collected today | unavailable; assumed in the reference |
| Reserve balance | debt-asset units | Not collected today | unavailable; assumed in the reference |
| Liquidator behaviour | rule | None | assumed (the profitability rule above) |

A missing depth ladder, a missing parameter, a missing price path or missing positions make the result `insufficient`, with the missing inputs named. No number is produced.

## Rules of the reference simulation

For each step `t = 1 … T`:
1. **Eligibility.** A position is eligible when `collateral · o_t · LT < debt`, compared exactly. Eligible positions are taken in order of health factor, then id.
2. **Repay and seize.** Repay `r = close_factor · debt`, and seize `s = r · (1 + bonus) / o_t`. If `s` exceeds the collateral, seize all of it, and `r = s · o_t / (1 + bonus)`.
3. **Market impact.** Sell `s` down the remaining ladder at `price_fraction · p_t` per level, best level first.
   - If the ladder cannot absorb `s`, the attempt is refused as `depth_exhausted`.
   - If `proceeds − gas < r`, it is refused as `unprofitable`.
   - A refused attempt consumes no depth.
   - An executed attempt consumes the depth it used, and that depth is not replenished within the run.
4. **Break-even.** A liquidation stops being profitable when the volume-weighted execution price falls below `o_t · (1 + gas / r) / (1 + bonus)`.

**End of the run.**
- `shortfall = Σ max(0, debt − collateral · p_T)`
- `reserve_drawdown = min(reserve, shortfall)`
- `bad_debt = shortfall − reserve_drawdown`

## Reference case (synthetic)

**Market.**
- Parameters: LT = 0.8, close factor = 0.5, bonus = 0.05, gas = 1, reserve = 50.
- Positions:
  - A: 10 collateral, 600 debt;
  - B: 10 collateral, 750 debt;
  - C: 4 collateral, 300 debt.
- Depth ladder: 5 units at 0.98·p, then 3 units at 0.97·p.
- Price path: `[100, 90, 90]`, with no oracle delay.
- There is no sampling, so there is no seed: the run is deterministic. Any sampled extension must fix and record its seed.

Each scenario changes one input.

| Scenario | Change | Shortfall | Reserve drawdown | Bad debt | Liquidations / refused | Not profitably liquidatable | Delay (steps) | Single-step baseline: breaches |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| R1 all clear | — | 0 | 0 | 0 | 2 / 0 | 0 of 2 | B 0, C 0 | 2 |
| R2 depth runs out | path `[100, 60, 60]` | 228.75 | 50 | 178.75 | 1 / 5 | 3 of 3 | B 0 | 3 |
| R3 oracle delay | delay 1 step | 0 | 0 | 0 | 2 / 0 | 0 of 2 | B 1, C 1 | 2 |
| R4 unprofitable | gas 10 | 0 | 0 | 0 | 1 / 2 | 1 of 2 | B 0 | 2 |
| R5 missing depth | depth absent | `insufficient` (missing: `depth`), no number | | | | | | |

The single-step baseline counts breaches at `p_1`. It says nothing about depth, shortfall or delay: in R2 it reports 3 breaches and no shortfall.

### Hand computation

**R1, step 1** (`p = o = 90`).
- Health factors:
  - A: `10·90·0.8/600 = 1.2`;
  - B: `720/750 = 0.96`;
  - C: `4·90·0.8/300 = 0.96`.
- B and C are eligible. They tie, so they are taken in id order.
- **B.**
  - `r = 0.5·750 = 375` and `s = 375·1.05/90 = 4.375`.
  - It sells 4.375 at `0.98·90 = 88.2`, which gives 385.875.
  - `385.875 − 1 ≥ 375`, so B is liquidated.
  - B is left with 5.625 collateral and 375 debt. The ladder is left with 0.625 and 3.
- **C.**
  - `r = 150` and `s = 150·1.05/90 = 1.75`.
  - It sells 0.625 at 88.2 = 55.125, and 1.125 at `0.97·90 = 87.3` = 98.2125. Total: 153.3375.
  - `153.3375 − 1 ≥ 150`, so C is liquidated.
  - C is left with 2.25 collateral and 150 debt. The ladder is left with 0 and 1.875.

**R1, step 2.**
- Health factors: B `5.625·72/375 = 1.08`, C `2.25·72/150 = 1.08`, A 1.2.
- None is eligible.
- Every position's collateral at 90 exceeds its debt, so the shortfall is 0.

**R2, step 1** (`p = o = 60`).
- Health factors: A 0.8, B 0.64, C 0.64. The order is B, C, A.
- **B.**
  - `r = 375` and `s = 375·1.05/60 = 6.5625`.
  - It sells 5 at 58.8 = 294, and 1.5625 at 58.2 = 90.9375. Total: 384.9375.
  - `384.9375 − 1 ≥ 375`, so B is liquidated.
  - B is left with 3.4375 collateral and 375 debt. The ladder is left with 0 and 1.4375.
- **C.** `s = 2.625` is more than the 1.4375 left, so the attempt is `depth_exhausted`.
- **A.** `s = 5.25`, so the attempt is `depth_exhausted`.

**R2, step 2.**
- B: HF `3.4375·48/375 = 0.44`, `r = 187.5`, `s = 3.28125`. The attempt is `depth_exhausted`.
- C and A are `depth_exhausted` again.

**R2, end.**
- Per-position shortfall:
  - A: `600 − 10·60 = 0`;
  - B: `375 − 3.4375·60 = 168.75`;
  - C: `300 − 4·60 = 60`.
- Shortfall is 228.75. Reserve drawdown is `min(50, 228.75) = 50`. Bad debt is 178.75.

**R3** (one step of oracle delay).
- At step 1 the oracle still reads 100. Every HF is above 1.06, so nothing is eligible, although B and C are below 1 at the market price.
- Step 2 repeats R1's step 1, so each liquidation comes 1 step after market eligibility.
- The end state is R1's.

**R4** (gas 10).
- B: `385.875 − 10 = 375.875 ≥ 375`, so B is liquidated.
- C: `153.3375 − 10 = 143.3375 < 150`, so the attempt is `unprofitable`, at step 1 and again at step 2.
- C's 4 collateral at 90 still covers its 300 debt, so the shortfall is 0.
- One of the two eligible positions was not profitably liquidatable.

## Metrics and wording

The outputs are:
- shortfall;
- reserve drawdown;
- bad debt;
- liquidation delay in steps after market eligibility;
- the share of eligible positions with a refused attempt (not profitably liquidatable);
- the remaining depth;
- the number of liquidations and refusals.

All are stated as **scenario results** for the stated inputs and rules. This follows the #231 wording: a result for a stated shock, with its assumptions and a range from stated parameter bounds where there is one. They are not forecasts or probabilities.

No probability and no "expected loss" is published unless the #249 calibration rule is met. Sampling error from any future sampled extension is not model confidence.

## Benchmark requirements

- **Baseline.** The existing single-step calculation, which counts breaches at the shocked price (`baseline_single_step` in the output). The simulation is compared with it on the same episodes.
- **Replay.** Episodes come from the loss-event record (#507), held point in time in the archive (#245). Each is evaluated walk-forward (#248), with inputs as known at each step.
- **Comparison.** The quantity compared is the recorded shortfall or bad debt for an episode against each method's scenario result. The margin over the baseline that would justify a build is **to be set after baseline measurement**.
- **Sensitivity and ablation.** Run without depth (infinite depth), without the profitability rule, with oracle delay 0, and with each parameter at its stated bounds. A component that does not change results on recorded episodes is removed.
- **Acceptable outcome.** "No improvement over the single-step baseline" is acceptable.

## Evidence requirements

- Each replay states its episode, its sources and their admissibility (#114, #195), the as-of time of every input, and the inputs that were assumed.
- A replay with any unavailable input reports `insufficient` for that episode. It is counted separately and never filled with zero.
- Results carry the reference version (`liquidation-reference/0.1.0`, or a later one) and the content of the inputs. A rerun gives the same output.

## Entry preconditions (pass/fail; all not met as of 2026-12-15)

The four gates that apply to every advanced family in [advanced-model-entry.md](advanced-model-entry.md) apply here too. Each is `not_measurable_yet`.

| Gate | Blocking issue |
| :--- | :--- |
| `archive_depth` | #245 |
| `reviewed_events` | #249 |
| `baseline_report` | #248 |
| `lineage_change_control` | #185 |

#509 adds the conditions below. They are recorded in the same row as `additional_entry_conditions`.

| Condition | Owning issue | State |
| :--- | :--- | :--- |
| The lending protocol track passes its gate | #505 | not met |
| Depth observations at ladder sizes exist for each collateral asset in scope | #177 | not met |
| A position-level source is recorded as admissible, including the right to publish results built on it | #195 | not met |
| The outside-compute row is approved by the designated owner | #202 | not met |
| Replay episodes from the loss-event record exist in the point-in-time archive | #507 | not met |
| The margin over the single-step baseline that would justify a build is set after baseline measurement | #509 | not met |

## Register rows for #202

Both rows are proposed and undecided. Neither names a vendor, price, capacity or date.

- **`position-level-lending-data`** (new). It is listed in `proposed_register_rows` of `advanced-model-entry.json`, submitted to #202, and blocks no M0–M2 issue.
- **Batch compute.** This is not a second row. #509 is recorded as a `later` consumer of `outside-compute-model-research`.

## Open items

- Liquidator behaviour beyond the profitability rule (partial fills, competition, ordering) is unmodelled.
- Supply and borrow caps and the reserve factor are listed but do not enter the reference rules.
- Depth replenishment between steps is assumed to be zero.
