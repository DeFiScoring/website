# Portfolio measures beyond concentration (#522): research specification

**Status:** research. The reference functions are in `worker/lib/portfolio-measures.js` (`portfolio-measures@0.1.0-research`), tested by `test/portfolio-measures.mjs` on synthetic legs. No route, page or stored figure uses them.
**Prepared:** 2026-12-15, S10. **Related:** #230 (look-through), #231 (stress lab), #177 (liquidity ladder), #245, #248 and #249 (validation), #511 (tail risk).

Every figure here is scenario arithmetic on stated inputs.

## Figures

| Figure | Formula | Unit | Inputs and evidence | Additive across positions? | State |
|---|---|---|---|---|---|
| Scenario contribution (peg loss) | per affected leg: −value × discount, at the stated value, low and high discount | USD | Look-through legs; the run's discount parameter, with its source | **Yes.** Value, low and high each sum exactly to the run's `value_change`; a run that does not reconcile is reported as `does_not_reconcile`. | reference function |
| Marginal concentration | HHI(by) with the position − HHI(by) without it | index points | Look-through legs; the `concentration()` rules (opaque and unknown rows excluded and reported) | **No.** Labelled `non_additive`, and no sum across positions is offered. | reference function |
| Exit capacity and time to exit | periods = ceil(value ÷ (depth per period × participation)) | periods of the stated length | Depth per period by underlying, with source and as-of; participation is a stated assumption in (0, 1] | No (per leg). The assessed share is reported beside it. | reference function. A leg without depth evidence is `not_assessed`, never 0 or infinite. |
| Gross and net exposure | gross = collateral + unlevered values; net = look-through total; reconcile net = gross − debt | USD | The lending fields on look-through legs; a collateral-reuse chain | gross: no (reuse double counts); net: yes | **specified only.** Lending legs are kept whole at net value (`lookthrough.js`), so an additive gross field there is a contract change. |
| Contributions for the other templates | liquidity withdrawal; oracle interruption | USD | — | — | **not built.** Those runs report exit capacity and breaches, not a per-leg value change. |

The depth ladder is an input. #177's three trade sizes are still to be specified, so no ladder constant exists yet; a caller passes one depth per underlying.

## Entry conditions for tail measures (VaR, expected shortfall)
A tail measure is not built until each check below holds. Every one is currently **not met**.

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
