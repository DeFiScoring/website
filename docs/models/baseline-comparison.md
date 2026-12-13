# Baseline comparison rule (#251)

Offline validation tooling. Code: `scripts/validation/baseline-comparison.mjs`. Test: `test/baseline-comparison.mjs`, run on synthetic cohorts in `test/fixtures/baseline-cohorts.mjs`.

The baseline functions (liquidity at a stated trade size, volatility, market cap) and their versioned descriptors belong to session 10's slice of #251 (PR #317, `docs/models/baselines.md`). This page covers only the rule the #248 walk-forward runner uses to put a class model next to those baselines.

## Interface
The rule accepts any model or baseline that exposes `score(view, subject) → { severity, abstained, reason }`, where `view` is the guarded as-of view.

For a baseline that returns a whole-cohort ranking with abstentions, `fromRanking({ id, version, kind, rank(view) })` adapts it:
- the cohort is ranked once per decision date;
- a subject that is not in the ranking counts as an abstention, never as last place.

## Rule
`compareToBaselines(entries, spec, model, baselines, opts)`:

- **Same panel.** Every model sees the same universe, decision dates, outcome labels (#249) and horizon. Cells are split by class and regime.
- **Paired.** Each model-vs-baseline comparison uses only subject-decisions where neither side abstained. `paired_decisions` and per-model abstention counts are reported.
- **Metric.** Concordance: the probability that a subject-decision followed by an outcome within the horizon has a higher severity than one that was not. Ties count as ½.
- **Interval.** A percentile bootstrap that resamples subjects (blocks) with replacement. It is seeded; the result records `method`, `level`, `resamples`, `seed` and `effective`, and the same seed reproduces the result exactly.
- **Minimum counts.** If `min_events` or `min_subjects` is unset or not met, the cell is `insufficient` and gets no comparison. The values are set after baseline measurement.
- **Statement.** An advantage is claimed only when the interval's lower bound is above zero. Otherwise the result says plainly that the model did not order outcomes better than that baseline beyond the uncertainty interval.

`outperformanceClaimAllowed(comparison, baselineId)` is true only when every complete cell shows an advantage. The test also scans public pages for copy that claims a model beats a baseline. No comparison has been run on real archived data, so no such claim is allowed today.

## What the synthetic test shows
These cohorts are synthetic and say nothing about any real model:
- When size or volatility orders the outcome, the rule reports no advantage for a model that does not use them.
- When only a planted composite orders the outcome, the rule credits the model against all three stand-in baselines.
- Missing or stale supply reduces the paired count; it does not rank the subject last.

Real comparisons need the archive (#245), the baseline functions (#317) and cap snapshots (#111).
