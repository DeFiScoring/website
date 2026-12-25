# Walk-forward validation harness

Status: draft (#248). Code: [`scripts/validation/walk-forward.mjs`](../../scripts/validation/walk-forward.mjs) and [`scripts/validation/as-of-view.mjs`](../../scripts/validation/as-of-view.mjs). This is offline tooling under `scripts/`, which the site build excludes. It makes no network calls and is not in the request path. Tests: [`test/walk-forward.mjs`](../../test/walk-forward.mjs) on a synthetic archive.

Input is archive entries in the `pit-archive/1` format from #245 (session 10). Outcomes and warning metrics come from #249 ([outcomes.md](outcomes.md)). Output is a `walk-forward-report/1` document. Results are **historical evaluation, not forecasts**.

## Guards

| Guard | How |
| :--- | :--- |
| Look-ahead | Models, fits and regime classifiers receive only a view at the decision time. Reading an entry ingested after that time, or observed after it, throws `LookAheadError` naming the record, its ingestion and observation times, and the decision time. Restatements ingested later are invisible to earlier decisions. |
| Fitting | A fold's parameters are fitted on a view that ends at its training end. The test window must start after an embargo, and the embargo must be at least the outcome horizon. Folds move forward in time; inclusive test windows cannot overlap, even at a shared endpoint. |
| Survivorship | The universe at each decision date is the archived membership known at that date, including subjects that later ended. Each fold reports how many such subjects it contains. A `survivors_only` mode exists only to show the bias and is labelled in the report. |
| Archive start | A run whose data range, or any fold's training or test window, starts before the first archive date is refused (`before_first_archive`). Nothing earlier was recorded as it was known then. An empty archive is refused. |
| Thin cells | Every fold lists every class and every declared regime, so an empty cell is visible. A cell with no decisions, or below the minimum subjects or events (pending baseline measurement) is `insufficient` and carries no metric. |
| Regimes | Definitions must be versioned and `frozen` before a run, and must state every threshold and window they use in `regimes.params`, which the classifier receives. A value the classifier closes over is not in its source text, so the hash could not see it change. The hash (version, labels, parameters, classifier source) is part of the report version. |
| Reproducibility | `report_version` hashes the harness, outcome definitions and their content hash, baselines with their versions and comparison settings, model id/version/params hash, regimes, folds, windows and minimums. `content_hash` hashes the canonical report. Rerunning on the same export, in any delivery order, gives the same bytes. |
| Language | Report text is linted against forward-looking and guarantee phrases. |

## Baselines in the report (#251)

`spec.baselines` holds exactly one liquidity, one volatility and one market-cap baseline. The report's `baselines` then carries the paired comparison ([baseline-comparison.md](baseline-comparison.md)) per class and regime, with intervals, the uncertainty method, the minimums and the data range. A cell below the minimums is `insufficient` and still states them.

Without baselines the report says `status: "missing"` and `publishable: false`. A `survivors_only` run is never publishable. `publishable` means only that the report has what a citation needs; it is not an approval.

## Warning rule

`warning_rule.min_severity` is a finite number, or `null` for a run that issues no warnings (every decision that does not abstain is silent). A non-finite value (`Infinity`, `-Infinity`, `NaN`) is refused by `runWalkForward` and `reportVersion` with `invalid_spec` and a message naming the field. It has no canonical form in the report, and `null` is the explicit way to state "no warnings". The test covers each refused value and the `null` run.

## Tail-risk block (optional, #511)

When the spec carries `tail_risk: { subjects, method, level, dataset?, params? }`, each fold gets a `tail_risk` block in the `walk-forward-tail/1` format, and the report gets a top-level `tail_risk` entry with the settings and their limitations. Without the option, neither key is present. The report keeps the format `walk-forward-report/1`, because the change is additive and optional, and its bytes are unchanged. The test pins both hashes for the v0.2.0 fixture run without a tail block; previous immutable report hashes remain historical. With the option, the settings enter `report_version`.

Per subject and fold, the block carries:
- `horizon_days`, `level`, `method`, `sample_size` (scored one-step decisions), `decisions`, `abstained_decisions`, `exceedances` and `expected_exceedances`;
- when assessed: the Wilson interval of the exceedance rate, the Kupiec likelihood ratio and p-value, and the Christoffersen independence and conditional-coverage results with the transition counts, all from `exceedanceBacktest` in [`tail-risk.mjs`](../../scripts/validation/tail-risk.mjs);
- when abstained: `abstention` with the tail-risk state and reason, the observation count and the minimum, and no test statistic. The reason comes from the short-history rule in `tail-risk.mjs` at the fold's first decision (`insufficient_history`, `withheld` for pegged assets or gaps, `stale_input`). Otherwise it is `below_backtest_min_obs` when fewer decisions were scored than `backtest_min_obs`.

**Point in time.** The fold's `as_of` is its test end. Each figure is computed from an as-of view at its decision date. The realized loss is read at the next decision date, and the last decision date is the test end, so nothing observed or ingested after the fold's `as_of` is read. The test checks that a late restatement and a later observation leave a fold's block unchanged.

Minimums, horizons and levels are the tail-risk reference values, pending baseline measurement. The test uses a fixture-only backtest minimum of 25, so that a 30-day synthetic fold can be assessed. The block describes historical exceedances and is not a forecast. Every series in the test is synthetic.

## Attribution of events to cells

An event counts in every class × regime cell in which the subject had a decision within the horizon before the event's start. Attribution is independent of score availability, even when every preceding decision abstains. Distinct events are keyed by subject, type and start. Abstentions are counted per cell and never as correct silence; a missing/non-finite severity (even without the explicit abstention flag) is withheld. Warnings follow the model version's stated rule (here: severity at or above a threshold, deduplicated per subject).

## Open items

- Real exports: need #245 on `main`. Once its `validation/lib/pit-archive.js` lands, the view will wrap `knownAt(…, { onRead })`, so both use one guard.
- The minimum counts, and a first run on real archived data.
- Storing reports as immutable artifacts referenced from the registry (#176) comes with the first real report.
