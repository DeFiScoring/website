# Portfolio measures beyond concentration (#522): research specification

**Status:** research. The reference functions are in `worker/lib/portfolio-measures.js` (`portfolio-measures@0.3.0-research`), tested by `test/portfolio-measures.mjs` on synthetic legs. No route, page or stored figure uses them.
**Prepared:** 2026-12-15, S10. **Related:** #230 (look-through), #231 (stress lab), #177 (liquidity ladder), #245, #248 and #249 (validation), #511 (tail risk).

Every figure here is scenario arithmetic on stated inputs.

## Figures

| Figure | Formula | Unit | Inputs and evidence | Additive across positions? | State |
|---|---|---|---|---|---|
| Scenario contribution (peg loss) | per affected leg: −value × discount, at the stated value, low and high discount | USD | Look-through legs; the run's discount parameter, with its source | **Yes.** Value, low and high each sum exactly to the run's `value_change`; a run that does not reconcile is reported as `does_not_reconcile`. | reference function |
| Marginal concentration | HHI(by) with the position − HHI(by) without it | index points | Look-through legs; the `concentration()` rules (opaque and unknown rows excluded and reported) | **No.** Labelled `non_additive`, and no sum across positions is offered. | reference function |
| Exit capacity and time to exit | periods = ceil(value ÷ (depth per period × participation)) | periods of the stated length | Depth per period by underlying, with source and as-of; participation is a stated assumption in (0, 1] | No. `rows` treat each leg as sold alone. `by_underlying` pools the legs that share one depth, and is the figure to use for the portfolio. The assessed share is reported beside it. | reference function. A leg without depth evidence is `not_assessed`, never 0 or infinite. |
| Exit capacity on a size ladder | per leg and size: share exitable in one period = min(1, depth at size × participation ÷ value); periods = ceil(value ÷ (depth at size × participation)); per size: assessed share and Σ over underlyings of min(pooled value, capacity) | share; periods; USD | Depth per period at each ladder size by underlying (`rungs`), with source and as-of; the ladder (until #177 publishes it) and participation are stated assumptions | Periods no; exitable value per size yes, over underlyings and not over legs | reference function `exitLadder()`. A leg or size without depth evidence is `not_assessed`. |
| Gross and net exposure | gross = Σ unlevered leg values + Σ collateral; debt = Σ debt; net = gross − debt, which must equal the look-through valued total exactly; leverage = gross ÷ net (not defined when net ≤ 0) | USD; ratio | `lending.collateral_value`, `debt_value` and, for reuse, `reuse_of` and `reused_value` on look-through legs | gross, debt, net: yes. Reused collateral is counted at each step and stated in `reused_collateral` and `reuse_chains`. Leverage: no. | reference function `grossNetExposure()`. Withheld when a leg's value is not collateral − debt, when reuse is out of bounds or loops, when several positions together reuse more than one loan borrowed, or when net does not reconcile. Leg values stay net, so there is **no look-through contract change** (`docs/data-contracts/lookthrough.md`, "Gross and net"). |
| Contributions for the other templates | liquidity withdrawal; oracle interruption | USD | — | — | **not built.** Those runs report exit capacity and breaches, not a per-leg value change. |

The depth ladder is an input. #177's three trade sizes are still to be specified, so no ladder constant exists yet; a caller passes one depth per underlying.

## Additivity rule per figure

`ADDITIVITY` in the module records one rule per figure. Non-additive figures are `concentration_index`, `exit_periods`, `leverage` and `tail_measure`. Their parts are shown only as marginal change (with and without a position), labelled as such.

## Reconciliation gate

`reconciliationGate(figure, lookthrough)` gives one of these states:

- `computed`: the figure reconciles and coverage is full.
- `partial`: it reconciles, but some value is opaque, unpriced, unknown or unavailable. Coverage is always stated.
- `not_assessed`: the figure was not assessed.
- `withheld`: there is no additivity rule, the legs do not sum to the valued total, or the figure does not reconcile.

Only `computed` and `partial` figures get a proposed #227 metric id (`portfolio.measure.<figure_id>`). Withheld figures get none.

## Entry conditions for tail measures (VaR, expected shortfall)
A tail measure is not built until each check below holds. Every one is currently **not met**. The module's `TAIL_MEASURES` lists portfolio VaR, portfolio expected shortfall and factor exposures as `deferred`, each with the checks it needs. A constant-correlation figure is not a substitute.

| # | Check | Owner |
|---|---|---|
| T1 | A point-in-time archive of the portfolio's underlying price series covers at least the backtest window (#245) | S09 / #245 |
| T2 | Outcome definitions for portfolio drawdowns are recorded (#249) | #249 |
| T3 | A walk-forward run on recorded data passes Kupiec and Christoffersen at the chosen level (#248, #511 backtests) | #248, #511 |
| T4 | The #511 comparison shows an improvement over the baseline on recorded data. The synthetic verdict is `no_demonstrated_improvement`. | #511 |
| T5 | Cross-asset dependence is evidenced (joint series, not independence by default) | research |
| T6 | Copy and claims review: the figure is labelled a model estimate with level, horizon and window, never a loss limit (#540) | #540 |

## Wording
Outputs and pages may say "scenario", "stated assumption", "assessed" and "not assessed". They may not describe these figures as a forecast or a prediction, give a likelihood, or present one as an expected loss. The test enforces this over the outputs and this document, except for this section.
