# Research: lending liquidation cascade with shared depth and collateral deterioration (#509 gap-fill)

**Session:** DFS-20261218-S22. **Issue:** #509 (parent #116; entry gates from #516). **Status:** `specified`, `reference-case-passing` (2026-12-18, synthetic fixtures only). It is not `replay-evaluated`, so no `build-recommended` or `build-not-recommended` is stated. **Review:** not yet reviewed (risk research and one engineer, owner action).

This page builds nothing for production, recommends no protocol parameter and publishes no figure. Every market, position, price, depth level and parameter below is **synthetic** and describes no real protocol or asset. Every number is a **scenario result** for the stated inputs and rules. None is a probability, a forecast or an expected loss, and none is a default probability.

## Relation to the #509 baseline

The #509 baseline of record is the single-market reference case in #704 (S08): [`lending-liquidation.md`](../lending-liquidation.md) and `validation/lib/liquidation-reference.js`. This page does not edit or replace it. Its "Open items" list four things the reference leaves out:
- collateral deterioration from the liquidations' own sales (the price path there is exogenous);
- depth replenishment between steps (assumed zero there);
- several markets drawing on the same collateral depth;
- the scenario engine's `results[]` shape (noted on #509).

This page specifies those extensions. With impact 0, replenishment 0 and one market, the rules here reduce exactly to #704's. The suite checks that by reproducing #704's published R1–R4 table. When #704's file is present, it also runs a differential check against it.

| Artefact | Path |
|---|---|
| Prototype (exact rationals, no random draws) | [`validation/lib/liquidation-cascade.js`](../../../validation/lib/liquidation-cascade.js) |
| Independent oracle (Python, stdlib `fractions` only, no shared code) | [`scripts/oracle/liquidation_cascade_oracle.py`](../../../scripts/oracle/liquidation_cascade_oracle.py) |
| Suite | [`test/liquidation-cascade.mjs`](../../../test/liquidation-cascade.mjs) |
| Verification record | [`docs/validation/risk/2026-12-18-s22-stress-and-dependency.md`](../../validation/risk/2026-12-18-s22-stress-and-dependency.md) |

## Question

For lending markets that share collateral, does a joint, path-dependent replay that includes the price impact of forced sales and depth recovery explain recorded shortfalls better than two simpler deterministic baselines?
- the single-step breach count (`baseline_single_step`, the #231 oracle template);
- #704's single-market reference with an exogenous path.

Replay on recorded episodes answers this, and replay is blocked (see "Entry preconditions"). The page fixes the model so that the replay can run once its inputs exist.

## Notation

| Symbol | Meaning | Unit |
|---|---|---|
| `k` | a collateral asset | — |
| `p_t^k` | exogenous price path, `t = 0 … T` (`p_0` is pre-shock) | debt-asset units per collateral unit |
| `λ_k` | permanent linear impact per unit sold (`impact_per_unit`) | per collateral unit |
| `ρ_k` | depth replenishment rate per step (`replenish_rate`), in [0, 1] | fraction |
| `L_k` | depth ladder: levels `i` with capacity `c_i` and price fraction `f_i` (best first, `f` non-increasing, `0 < f ≤ 1`), or `infinite` | collateral units |
| `S_t^k` | cumulative units of `k` sold by executed liquidations through step `t` | collateral units |
| `m_t^k` | mark price | debt-asset units |
| `o_t` | a market's oracle price | debt-asset units |
| `LT, cf, b, g, R` | per market: liquidation threshold, close factor, bonus, gas and inclusion cost, reserve | ratio, ratio, ratio, debt units, debt units |
| `d` | per market: oracle delay in whole steps | steps |

All arithmetic is exact (rationals). Comparisons are exact.

## Inputs

Schema `liquidation-cascade-input/1`. Each input carries the same tag as in #704: **observed** (a source contract exists and is collected today), **assumed** (a stated modelling choice) or **unavailable** (not collected today).

| Input | Source contract | Tag |
|---|---|---|
| `assets.k.price_path` | `pit-archive/1` through the as-of view (#245). Recorded episode paths do not exist yet. | unavailable for replay; synthetic here |
| `assets.k.depth` | #177 `liquidityAtLadder` contract; no collector for collateral assets | unavailable; synthetic here |
| `assets.k.impact_per_unit` (`λ`) | None. Estimating it needs trade-level or depth-change observations around liquidation events. | **assumed**; no default; must be stated |
| `assets.k.replenish_rate` (`ρ`) | None. Estimating it needs depth snapshots at sub-step cadence after large sales. | **assumed**; no default; must be stated |
| `markets[].collateral_asset` | #517 `collateralised_by` edges (schema exists; market-wide coverage unavailable, #509) | unavailable market-wide |
| `markets[].params`, `oracle_delay_steps`, `positions` | As #704 | as #704 (mostly unavailable; LT observed per scanned position only) |
| `options.profitability_rule` | Ablation switch; default on | assumed |

The prototype sets no value for any assumed parameter. A missing one is `insufficient` and named.

## Rules

For `t = 1 … T`, in this order:

1. **Replenish** (`t ≥ 2`, finite ladders). For each level, `left_i ← left_i + ρ_k · (c_i − left_i)`.
2. **Mark.** `m_t^k = p_t^k · (1 − λ_k · S_{t−1}^k)`, with `S_0 = 0` and `m_0^k = p_0^k`. If `m_t^k ≤ 0`, the run is `out_of_domain` and carries no number.
3. **Oracle.** For each market, `o_t = m^k_{max(0, t − d)}`, the delayed mark of its collateral asset.
4. **One queue for all markets.** A position is eligible when `collateral · o_t · LT < debt` (exact). The eligible positions of every market go into one queue ordered by health factor `collateral · o_t · LT / debt`, then market id, then position id. The queue is fixed at the start of the step, as in #704.
5. **Repay, seize, sell.** As #704: `r = cf · debt` and `s = r(1 + b) / o_t`. If `s > collateral`, then `s = collateral` and `r = s · o_t / (1 + b)`. Sell `s` into the asset's **one shared ladder** at `f_i · m_t^k`, best level first (infinite depth: at `m_t^k`).
   - The ladder cannot absorb `s` → refused, `depth_exhausted`.
   - The profitability rule is on and `proceeds − g < r` → refused, `unprofitable`.
   - A refusal consumes nothing.
   - An execution consumes the depth it used, reduces debt by `r` and collateral by `s`, and adds `s` to `S^k`. The mark for the current step does not change; the next step's mark does.

**End of the run.**
- Valuation `v^k = p_T^k · (1 − λ_k · S_T^k)`, which includes the step-`T` sales. If `v^k ≤ 0`: `out_of_domain`.
- Per market: `shortfall = Σ max(0, debt − collateral · v^k)`, `reserve_drawdown = min(R, shortfall)`, `bad_debt = shortfall − reserve_drawdown`.
- Reserves are not pooled across markets. Totals are sums over markets.

**Reduction.** With `λ = 0`, `ρ = 0` and one market, `m_t = p_t` and `v = p_T`, and rules 1–5 are #704's rules.

### Why impact is linear and permanent

This is the simplest monotone choice with one parameter. It has the Almgren–Chriss permanent-impact form, and its validity domain is explicit (`λ · S < 1`). It is a modelling **assumption**, not an estimate. Square-root and transient-impact forms are listed under open items. They are not compared here, because no recorded data exists to choose between them.

## No double counting

Two rules prevent a unit of liquidity or collateral value from being counted twice:
- **Shared liquidity.** There is one ladder per collateral asset, consumed by every market using that asset in one ordered queue. Depth taken by one market is not available to another in the same step. Replenishment returns at most what was consumed.
- **Shared collateral value.** There is one mark per collateral asset. Every market's sales move it, and every market's positions are valued at it.

The output carries per-level accounting (`capacity`, `replenished`, `sold`, `remaining`). The suite checks, exactly, on every fixture and seeded case that:
- `sold = capacity + replenished − remaining` per level;
- `Σ sold = S_T`;
- `S_T` equals the sum of seized collateral over executed liquidations on that asset.

## Direct vs indirect attribution

For market `m`:
- **direct** = the metric when `m` is run alone on fresh ladders with the same exogenous paths (its own shock, its own sales);
- **indirect** = joint − direct: what reaches `m` through the other markets' use of the shared depth and their effect on the shared mark.

Then `Σ_m (direct + indirect) = joint total` exactly (`identity_holds`, tested). `isolation_error = Σ direct − joint` is what a reader gets by running each market on its own, which counts the shared depth once per market and ignores the other markets' sales. **The sign of the isolation error is not fixed** (C1 vs C4 below). Markets that share collateral must therefore be run jointly. Neither "isolated" nor "joint" is a conservative bound on the other.

## Ablations and baselines

`ablate(input)` runs the full model, then each variant with one mechanism removed:

| Variant | Change |
|---|---|
| `no_impact` | `λ = 0` for every asset |
| `no_replenishment` | `ρ = 0` |
| `infinite_depth` | every ladder `infinite` |
| `no_profitability_rule` | execute even when `proceeds − g < r` |
| `no_oracle_delay` | `d = 0` for every market |
| `isolated_markets` | sum of standalone runs (the double-counting comparison) |

Each row gives totals and the exact delta against the full run, next to `baseline_single_step` (breaches at `p_1`, no depth, no impact). #704's benchmark rule applies: a mechanism that does not change results on **recorded** episodes is removed. "No improvement over the baselines" is an acceptable outcome.

## Ranges: `results[]` envelope

`envelope(input, bounds)` returns the scenario engine's shape `{metric, unit, value, low, high, range_basis, status}` (as in `worker/lib/scenarios.js`) for `total_shortfall`, `total_reserve_drawdown`, `total_bad_debt` (debt-asset units), `liquidations` and `refused_attempts` (count).
- `bounds` is a list of at most 5 `{path, low, high}` entries over assumed parameters, for example `assets.X.impact_per_unit`, `markets.M.params.gas_cost` or `markets.M.oracle_delay_steps`. The stated value must lie in `[low, high]`; otherwise the result is `invalid`.
- Every combination of `{low, stated, high}` is run (at most 3^n, deduplicated). `low` and `high` are the minimum and maximum over the evaluated points.
- `range_basis` says so: "grid envelope … min and max of the evaluated points only; not a confidence interval and not a bound between grid points". The model is not monotone in its parameters (C3), so the grid's extremes need not bound points between them.
- With no bounds, every row is exact: `low = value = high`.
- **If any grid run abstains, the range is withheld**: `low` and `high` are null, `status` is `range_not_available`, and the reason gives the count. A partial range is never shown.

## Abstention

| State | When | Output |
|---|---|---|
| `insufficient` | any required input is absent, including `λ` and `ρ` (no defaults) | the missing inputs, by path; no number |
| `invalid` | inconsistent input: price ≤ 0; fraction outside (0, 1]; rising ladder; quantity ≤ 0; `ρ ∉ [0, 1]`; `λ < 0`; LT or close factor outside (0, 1]; negative bonus, gas or reserve; unknown collateral asset; duplicate ids; price paths of different length | the problems; no number |
| `out_of_domain` | the impact model drives a mark or the valuation to zero or below (`λ · S ≥ 1`) | the asset and step; no number |

Attribution, ablation and envelope abstain whenever the run they depend on abstains.

## Reference fixtures (synthetic) and hand computation

Unless stated otherwise, the parameters are #704's: LT = 0.8, close factor = 0.5, bonus = 0.05, gas = 1, reserve = 50 per market. There is no oracle delay. The fixtures are built by `CASCADE_FIXTURES` in the prototype.

| Fixture | Change from #704 | Shortfall | Reserve drawdown | Bad debt | Liquidations / refused | Without the mechanism |
|---|---|---|---|---|---|---|
| R1–R4 | none (`λ = ρ = 0`, one market) | as #704's table | | | | identical to #704 |
| C1 shared depth | two markets M1, M2 on one ladder (5 @ 0.98, 3 @ 0.97); each holds B = (10, 750); path `[100, 70, 70]` | 118.75 | 100 | 18.75 | 1 / 3 | isolated: 137.5 / 100 / 37.5 |
| C2 impact | one market, P = (10, 700); ladder 10 @ 0.98; path `[100, 80, 80]`; `λ = 8/147` | 65.625 | 50 | 15.625 | 2 / 0 | `no_impact`: 0 / 0 / 0 |
| C3 replenishment | #704 R2 with `ρ = 1/2` | 238.125 | 50 | 188.125 | 2 / 4 | `no_replenishment`: #704 R2, 228.75 / 50 / 178.75 |
| C4 shared impact | C2's market twice (M1, M2), one ladder and one mark | 267.5 | 100 | 167.5 | 2 / 2 | isolated: 131.25 / 100 / 31.25 |
| C5 out of domain | C2 with `λ = 0.25` | `out_of_domain`, no number | | | | |

### C1: shared depth (isolation overstates)

**Step 1** (`m = o = 70`).
- Both B positions have HF `10·70·0.8/750 = 0.74667`. They tie, so they go in market-id order.
- **M1.B.**
  - `r = 375` and `s = 375·1.05/70 = 5.625`.
  - It sells 5 at `0.98·70 = 68.6` (343) and 0.625 at `0.97·70 = 67.9` (42.4375). Proceeds: 385.4375.
  - `385.4375 − 1 ≥ 375`, so B is liquidated. It is left with 4.375 collateral and 375 debt. The ladder is left with 0 and 2.375.
- **M2.B.** `s = 5.625 > 2.375`, so the attempt is `depth_exhausted` (3.25 unsold).

**Step 2.**
- M1.B: HF `4.375·56/375 = 0.6533`, `s = 187.5·1.05/70 = 2.8125 > 2.375`, `depth_exhausted`.
- M2.B: HF 0.74667, `s = 5.625`, `depth_exhausted`.

**End.**
- M1: `375 − 4.375·70 = 68.75` → drawdown 50, bad debt 18.75.
- M2: `750 − 10·70 = 50` → drawdown 50, bad debt 0.
- Joint: 118.75 / 100 / 18.75.

**Isolated.** Each market alone is M1's case: 68.75 / 50 / 18.75. The sum is 137.5 / 100 / 37.5.
- The isolation error is +18.75 on shortfall and on bad debt. M2's indirect shortfall is −18.75.
- The reason: run alone, M2's step-1 liquidation goes through and pays the bonus `375·0.05 = 18.75` out of the collateral of a position that later cannot be liquidated further. In the joint run, the depth is gone and that transfer does not happen.

### C2: collateral deterioration from the liquidations' own sales

**Step 1** (`m = 80`).
- HF `10·80·0.8/700 = 0.9143`.
- `r = 350` and `s = 350·1.05/80 = 4.59375`. It sells at 78.4, for proceeds 360.15. `360.15 − 1 ≥ 350`, so P is liquidated.
- P is left with 5.40625 collateral and 350 debt. `S_1 = 4.59375`.

**Step 2.**
- `λ·S_1 = (8/147)·4.59375 = 1/4`, so `m_2 = 80·(3/4) = 60`.
- HF `5.40625·60·0.8/350 = 0.7414`.
- `r = 175` and `s = 175·1.05/60 = 3.0625`. It sells at 58.8, for proceeds 180.075. `180.075 − 1 ≥ 175`, so P is liquidated.
- P is left with 2.34375 collateral and 175 debt. `S_2 = 7.65625`.

**End.**
- `λ·S_2 = 61.25/147 = 5/12`, so `v = 80·(7/12) = 140/3`.
- Shortfall: `175 − 2.34375·140/3 = 175 − 109.375 = 65.625`. Drawdown 50, bad debt 15.625.

**`no_impact`.**
- Step 2 at 80: `s = 2.296875`, liquidated. P is left with 3.109375 collateral and 175 debt.
- Valued at 80, that is 248.75 > 175, so the shortfall is 0.
- Impact alone creates the whole 65.625.

### C3: replenishment can raise bad debt

**Step 1.** Step 1 is #704 R2's: B is liquidated (6.5625 sold); C and A are `depth_exhausted`. The ladder is left with 0 and 1.4375, so 5 and 1.5625 were consumed.

**Step 2.**
- With `ρ = 1/2`, the ladder is refilled to `0 + 2.5 = 2.5` and `1.4375 + 0.78125 = 2.21875`.
- **B** (HF 0.44, first).
  - `r = 187.5` and `s = 3.28125`.
  - It sells 2.5 at 58.8 (147) and 0.78125 at 58.2 (45.46875). Proceeds: 192.46875. `192.46875 − 1 ≥ 187.5`, so B is liquidated.
  - B is left with 0.15625 collateral and 187.5 debt.
- **C and A.** C and A are `depth_exhausted` (1.4375 left).

**End.**
- B: `187.5 − 0.15625·60 = 178.125`. C: 60. A: 0.
- Shortfall 238.125, drawdown 50, bad debt 188.125.

**Comparison with #704 R2** (no replenishment, 228.75). The difference is +9.375, which is exactly the bonus `187.5·0.05` paid on liquidating an already insolvent position. More depth is not uniformly better. Liquidation incentives paid on insolvent positions transfer collateral value to liquidators. The model is therefore **not monotone** in `ρ` or in depth, which is why the envelope states its grid basis.

### C4: shared impact (isolation understates)

**Step 1** (`m = 80`). M1.P and M2.P tie at HF 0.9143, so they go in market-id order. Both are liquidated exactly as in C2's step 1. `S_1 = 9.1875`. The ladder is left with 0.8125.

**Step 2.**
- `λ·S_1 = 73.5/147 = 1/2`, so `m_2 = 40`.
- Each P: HF `5.40625·40·0.8/350 = 0.4943`, `s = 175·1.05/40 = 4.59375 > 0.8125`, `depth_exhausted`.

**End.**
- `v = 40`: there were no step-2 sales.
- Each market: `350 − 5.40625·40 = 133.75` → drawdown 50, bad debt 83.75.
- Joint: 267.5 / 100 / 167.5.

**Isolated.** The sum is twice C2: 131.25 / 100 / 31.25. The isolation error on bad debt is `31.25 − 167.5 = −136.25`, and each market's indirect bad debt is +68.125.

### C5: out of domain

With `λ = 0.25`, after step 1, `1 − 0.25·4.59375 = −0.1484 ≤ 0`. The step-2 mark is not positive, so the run is `out_of_domain` and gives no number.

## Findings on the synthetic fixtures (not evidence about any real market)

1. **Joint runs are required** when markets share collateral. The isolation error changes sign between C1 and C4, so no single "isolated is conservative" rule holds.
2. **Impact can create the whole shortfall** (C2). The exogenous-path reference reports zero for the same inputs.
3. **More depth or replenishment can raise bad debt** (C3) because of bonuses paid on insolvent positions. Ranges must not assume monotonicity.

All three are properties of the stated rules on invented inputs. Whether any of them is material on recorded episodes is the open replay question.

## Entry preconditions (pass/fail; all not met as of 2026-12-18)

The `lending_liquidation` row in #704's `advanced-model-entry.json` applies unchanged: the four common gates (`archive_depth` #245, `reviewed_events` #249, `baseline_report` #248, `lineage_change_control` #185) and its six additional conditions (#505, #177, #195, #202, #507, #509). This page does not edit that row. The cascade adds these conditions, proposed for the same row when #704 lands:

| Condition | Measured by | Owning issue | State |
|---|---|---|---|
| `λ` for each collateral asset in scope is estimated from recorded trade or depth-change data around liquidation events, with the estimate's uncertainty | depth collector at ladder sizes | #177 | not met (no collector) |
| `ρ` is estimated from depth snapshots taken after large sales | same | #177 | not met |
| The markets that share each collateral asset are recorded as current `collateralised_by` edges | #517 as-of view | #517 | schema met; market-wide coverage not met (#509) |
| On recorded episodes, the joint cascade beats both deterministic baselines (single-step and #704's reference) by the margin #509 sets after baseline measurement | #248 walk-forward report | #509 | not measurable yet |

Until all of these and the #704 row are met, the cascade stays research tooling. It is not wired, served, scheduled or shown.

## Research-only vs implemented

| Capability | State |
|---|---|
| Specification (this page) | written; not reviewed |
| Multi-market cascade with impact, replenishment and shared depth | **prototype, research tooling only**, in `validation/lib/`; no route, table, migration, cron or page |
| Direct vs indirect attribution, isolation error | prototype; tested |
| Ablations against the single-step baseline | prototype; tested on synthetic fixtures only |
| `results[]` grid envelope with withheld ranges on abstention | prototype; tested |
| Independent Python oracle | implemented; agrees exactly on fixtures and seeded cases |
| Differential check against #704's reference | implemented; **NOT RUN** until #704's file is on the checkout |
| Estimates of `λ`, `ρ` and market-wide positions | **not available**; no data |
| Replay on recorded episodes; comparison margin | **not available**; blocked on #245, #507, #248 |
| Probability, expected loss or default probability | **not produced and not planned** without the #249 calibration rule |

## Reproduce

```bash
node test/liquidation-cascade.mjs
```

```bash
ORACLE_RANDOM_PER_FN=1000 node test/liquidation-cascade.mjs
```

The oracle can also be run alone. It reads a JSON array of `{id, op, input, bounds}` on stdin, where `op` is one of `run`, `attribute`, `ablate` or `envelope`:

```bash
python3 -I scripts/oracle/liquidation_cascade_oracle.py < cases.json
```

## Open items

- Impact form: square-root and transient (decaying) impact; per-venue ladders for one asset.
- Liquidator behaviour beyond the profitability rule (partial fills, competition, ordering, gas auctions), as in #704.
- Supply and borrow caps and the reserve factor are still outside the rules, as in #704.
- Cross-asset effects: a sale of one collateral asset does not move another's mark. Correlated paths are supplied exogenously.
- Debt-asset depeg: the debt asset is the numeraire, with price 1. Combining with #515's redemption-run template is not specified.
- Seeded sampling over paths is not specified. Any sampled extension must fix and record its seed, and sampling error is not model confidence (#704).
