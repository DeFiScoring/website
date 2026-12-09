# Simple baselines and the comparison rule (#251)

Offline validation tooling. Code: `scripts/validation/baselines.mjs`. Test: `test/baselines.mjs`, run on synthetic fixtures in `test/fixtures/baseline-cohorts.mjs`.

## Baselines

Each baseline is a versioned model. Its version is the module version plus a hash of its definition, so changing the trade size, window or dataset gives a new version. Each reads only through the guarded as-of view (#248). The baselines are:

| Baseline | Input | Ordering |
|---|---|---|
| `baseline-liquidity` | Depth at a **stated trade size** (`depth_usd_<size>`), most recent value within `max_age_seconds` | Less depth = higher severity |
| `baseline-volatility` | Realised volatility of log returns over a fixed `window_days`; needs at least `min_points` prices | Higher = higher severity |
| `baseline-market_cap` | Point-in-time USD market cap, most recent value within `max_age_seconds` | Smaller = higher severity |

Severity is a percentile rank (0–100) among the members of the cohort that have the input on the decision date. It is an ordering, not a probability.

When input is **missing or stale**, the baseline **abstains** with the reason `baseline_input_missing_or_stale`. An abstaining subject is left out of the ranking and does not take last place.

## Comparison rule

`compareToBaselines(entries, spec, model, baselines, opts)` scores the class model and every baseline on the same decision panel: same universe, decision dates, outcome labels (#249) and horizon. It does this per class and regime.

- **Paired:** each model-vs-baseline comparison uses only subject-decisions where neither side abstained. Abstentions are counted per model.
- **Metric:** concordance, the probability that a subject-decision followed by an outcome within the horizon has a higher severity than one that was not. Ties count ½.
- **Interval:** a percentile bootstrap that resamples subjects (blocks) with replacement. It is seeded, and reports level, number of resamples, seed and effective count.
- **Minimum counts:** if `min_events` or `min_subjects` is unset or not met, the cell is `insufficient` and has no comparison.
- **Statement:** when the interval does not exclude zero, the report says plainly that the model did not order outcomes better than that baseline beyond the uncertainty interval.

`outperformanceClaimAllowed(comparison, baselineId)` is true only when every complete cell shows an advantage. The test also scans public pages for copy claiming a model beats a baseline. No comparison has been run on real archived data, so no such claim is allowed today.

## What is not measured yet

The fixtures are synthetic. They prove three things: the rule detects a model that is no better than size or volatility, it credits one that is, and it treats missing supply as an abstention. They say nothing about any real model. Real comparisons need the point-in-time archive (#245) and real cap snapshots (#111).
