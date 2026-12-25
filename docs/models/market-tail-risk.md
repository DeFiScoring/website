# Market tail risk: candidate specification and reference cases

Status: research draft (#511, parent #112). No model is activated, and no figure is published. Publishing a tail feature needs a model-version change under #185. Results below come from **synthetic series only** and say nothing about any real asset.

- Code: [`scripts/validation/tail-risk.mjs`](../../scripts/validation/tail-risk.mjs). This is offline tooling and is not in the request path.
- Test: [`test/validation-tail-risk.mjs`](../../test/validation-tail-risk.mjs), run with `node validation/run.mjs`.
- Inputs: read only through [`scripts/validation/as-of-view.mjs`](../../scripts/validation/as-of-view.mjs), from `pit-archive/1` price observations (#245).

## Common terms

- **Return.** The daily log return `r_t = ln(P_t / P_{t-1})`. A loss is `L_t = -r_t`. Units are a fractional log-return loss over the horizon.
- **Horizon.** One day in the reference implementation. Any other horizon is `withheld` (`horizon_not_supported_by_reference`). Production horizons are model-version parameters (#176), set after baseline measurement.
- **Level.** The reference fixtures use 97.5% and 99%. Production levels are set the same way as horizons.
- **Window.** The reference window is the last 1000 days before the decision time.
- **Required label.** Every emitted figure states `horizon_days`, `level`, `method`, `window_days` and `data_range`. `assertLabelled` rejects a figure that lacks any of them.
- **Primary measure.** Expected Shortfall (ES) is the primary tail measure, and VaR is reported beside it.
- **Not a probability or forecast.** No figure is a probability of loss or a forecast. Each is a loss quantile, and the mean beyond it, over the stated historical window.

## Candidates

The minimum observation counts are reference values for the synthetic fixtures. Production minimums are pending baseline measurement.

| Method | Formula | Minimum returns (reference) | Failure modes → state |
| :--- | :--- | :--- | :--- |
| `realized_vol` (existing feature) | σ = sample standard deviation of r. VaR = σ·z_α, ES = σ·φ(z_α)/(1−α), assuming normality. | 20 | Short history → `insufficient_history` |
| `ewma` | σ²_{t+1} = λσ²_t + (1−λ)r²_t, with λ = 0.94 (reference) and seed = mean r² over the first 30 returns. The normal VaR/ES uses σ_{T+1}. | 30 | Short history → `insufficient_history` |
| `garch11` | h_{t+1} = ω + αr²_t + βh_t, fitted by Gaussian quasi-maximum likelihood. Parameters are transformed so that ω > 0, α, β ≥ 0 and α + β < 1. The fit is deterministic Nelder–Mead from a fixed start. | 500 | Non-convergence or a non-finite likelihood → `fit_failed`, with no number |
| `gjr_garch_t` | h_{t+1} = ω + (α + γ·1[r_t<0])r²_t + βh_t, with standardized Student-t innovations (ν > 2.05). Persistence is α + γ/2 + β < 1. | 750 | Same as GARCH(1,1) → `fit_failed` |
| `historical` | VaR is the ⌈αn⌉-th order statistic of the losses. ES is the mean of the worst (1−α) share of the losses, counting only part of the loss at the VaR (Acerbi and Tasche 2002). It is exact when losses tie. | 250 | Short history → `insufficient_history`, or the labelled fallback (below) |
| `fhs_ewma`, `fhs_garch11`, `fhs_gjr_t` | Filtered historical simulation. Standardized residuals z_t = L_t / σ_t give VaR = σ_{T+1}·q_α(z) and ES = σ_{T+1}·ES_α(z), with ES as for `historical`. | Same as the filter: 250, 500 or 750 | The filter's own failure. A filter with no variance on some day → `fit_failed` (`filter_has_no_variance`) |
| `pot_gpd` | Peaks over threshold. A GPD is fitted by MLE to the exceedances over the 95% loss quantile u. VaR = u + (β/ξ)[((n/N_u)(1−α))^(−ξ) − 1] and ES = (VaR + β − ξu)/(1−ξ). The fit reports asymptotic standard errors and a 95% interval for ξ, and checks ξ for stability at the 90, 92.5, 95, 96 and 97% thresholds. When a threshold cannot be fitted, `stable` is null, not true. | 1000 | Fewer than 30 exceedances, non-convergence or ξ ≤ −0.5 → `fit_failed`. A level below the threshold (`level_below_threshold`), or ξ ≥ 1, where ES is undefined (`es_undefined_for_this_tail`), gives no figure. `levels_without_figure` lists both. With no figure at any level the state is `withheld`. |

## States and abstention

The states, per subject and method, are:
- `assessed`
- `insufficient_history` (the count and the minimum are shown)
- `fallback_prior` (labelled)
- `fit_failed`
- `stale_input`
- `withheld`

The rules are:
- **Short history.** Below a method's minimum, the method abstains and shows its count.
  - For `historical` and `fhs_ewma` only, and only when a peer-group prior from the class cohort is supplied, the result is the labelled fallback `fallback_prior`.
  - The fallback is a robust EWMA estimate, √(π/2)·EWMA(|r|), floored at the prior. It has `confidence: low`.
  - The fallback lowers confidence, never severity. Each figure is at least both the prior and the asset's own estimate.
  - GARCH-family methods never fall back.
- **Gap.** A gap longer than 3 days inside the window gives `withheld` with reason `gap_in_series`, and the gap is listed. Returns across a gap are not daily returns.
- **Daily prices only.** The horizon is one day, so the prices must be daily. Two prices less than 12 hours apart, or a typical spacing above 36 hours, give `withheld` with reason `series_not_daily`. A single step of two or three days is allowed and counted in `multi_day_returns`.
- **One source.** Prices from several sources are never joined. Without a named source the result is `withheld` with reason `source_not_chosen`.
- **No movement.** A price that never changed in the window gives `withheld` with reason `price_never_changed`, not a loss of 0.
- **Stale input.** A last price older than 3 days at the decision time gives `stale_input`.
- **Pegged.** A series within ±2% of 1 for at least 95% of the window, or a subject with the class hint `stablecoin`, gives `withheld` with reason `pegged_asset_routed_to_189`. Pegged assets belong to #189.

## Exceedance backtests

`exceedanceBacktest` scores one-step decisions. Each decision uses its own as-of view. The realized loss is read from the next decision's view and is used only to score the earlier decision. It must cover the figure's own horizon: a decision whose realized loss spans a week is not scored, and `abstained_wrong_horizon` counts it. The backtest reports:

- **Kupiec**: unconditional coverage, as a likelihood ratio and p-value with 1 degree of freedom.
- **Christoffersen**: independence and conditional coverage, with 1 and 2 degrees of freedom.
- **McNeil–Frey (2000)**: the named ES backtest. On exceedance days the standardized residual (L − ES)/σ should have mean 0. A one-sided t-test with n − 1 degrees of freedom is used. Days with no σ are left out, and residuals that do not vary give no test result.
- **Exceedance rate**: with a Wilson 95% interval.

A cell with fewer than `backtest_min_obs` decisions (250 in the reference; production value pending) is `insufficient` and shows counts only.

## Comparison with the volatility baseline

`compareWithBaseline` sets a candidate's exceedance rate beside the realized-volatility normal VaR, which is the existing feature that the #251 volatility baseline ranks. Both 95% intervals are shown.

The stated rule: improvement is claimed only when the baseline's interval excludes the nominal rate and the candidate's interval includes it. Every other outcome reads `no_demonstrated_improvement`, and an insufficient cell reads `insufficient`.

Synthetic reference result: one GARCH series, 400 decisions at 99%.
- `fhs_ewma`: 5/400 exceedances, interval [0.0054, 0.0289].
- `realized_vol`: 3/400 exceedances, interval [0.0026, 0.0218].
- Verdict: **no demonstrated improvement**.

This demonstrates the software only. It is not evidence about any method on real data.

## Reference cases (synthetic, planted parameters, tolerances in the test)

| Fixture | Planted | Checked |
| :--- | :--- | :--- |
| Constant volatility | σ = 0.02, n = 2000 | Realized σ within 5%. Historical 99% VaR within 10% of σ·z. |
| Clustered volatility | GARCH ω = 2e−6, α = 0.08, β = 0.90, n = 4000 | α within 0.03, β within 0.04, persistence within 0.02 |
| Asymmetric response | GJR-t α = 0.03, γ = 0.10, β = 0.90, ν = 6 | γ within 0.04 and γ > α. ν within 2. |
| Heavy tails | Student-t ν = 4 (tail index ξ = 0.25), n = 20000 | ξ within 0.10 and inside its 95% interval. Stable across thresholds. Normal tails give ξ < 0.1. |
| Short series | 30 returns | Abstention with count, or the labelled fallback. Never a full-model estimate. |
| Gap | 5 missing days | `withheld: gap_in_series` |
| Pegged | Price ≈ 1 | `withheld: pegged_asset_routed_to_189` |

A separate calculation, [`scripts/oracle/tail_risk_oracle.py`](../../scripts/oracle/tail_risk_oracle.py), covers 60 samples with exact fractions, and the t and Pareto figures by numerical integration. The test compares the module with its frozen results.

The test also checks:
- determinism (identical inputs, or the same inputs in reversed order, give the same result hash);
- a restatement ingested after the decision time is invisible;
- a degenerate series gives `fit_failed` with no number;
- the walk-forward language lint (#248) finds nothing.

## Compute note

The fits were measured per asset on 1000 returns, on the CI-class container used for this change:
- GARCH(1,1): about 5 ms.
- GJR-GARCH-t: about 15–25 ms.
- POT: about 1 ms.
- Process peak RSS: about 86 MB for the whole test process.

The reproducible record is `docs/models/tail-risk-compute.json`, written by `node --expose-gc scripts/validation/tail-risk-compute.mjs --write`. It covers four synthetic assets (constant, GARCH, GJR-t and Student-t, 1000 returns each) and each of the nine methods plus all methods together. For each it gives:
- median and maximum fit time over the runs, after a warm-up;
- heap allocated by one call (a lower bound if a collection ran mid-call);
- heap still retained by the result;
- process peak RSS, runtime and venue.

`test/validation-tail-risk.mjs` refuses a record with a missing row, no venue, or no exposed GC. On 2026-12-24 (Node 22, linux-x64, CI-class container) every median was under 25 ms, the slowest single run took 42 ms, and peak RSS was about 82 MB. These figures are evidence of scale, not service objectives; rerun the script on the machine that matters.

Every fit runs as offline tooling on a contributor machine or in CI. It would also fit inside a Cloudflare-hosted job's limits at this size, but that is unmeasured on Workers and not claimed. No row for #202 is needed for these candidates.

## Selection record

**No method is adopted.** Selection needs:
- real archive depth (#245);
- reviewed outcomes (#249);
- the walk-forward run of the #251 baselines on recorded data (#248).

None of these exist yet. "No candidate beats the baseline" remains an acceptable outcome.

## Remaining acceptance

- **Walk-forward report attachment.** Done on synthetic data: `runWalkForward` attaches an optional per-fold `walk-forward-tail/1` block when the spec sets `tail_risk` (see [walk-forward.md](walk-forward.md#tail-risk-block-optional-511)). Below the minimum history or backtest length, a subject abstains with the reason and counts only.
- **Recorded-data comparison.** A comparison on recorded data, with production minimums, horizons and levels, is pending baseline measurement.
