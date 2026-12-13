# Walk-forward validation harness

Status: draft (#248). Code: [`scripts/validation/walk-forward.mjs`](../../scripts/validation/walk-forward.mjs) and [`scripts/validation/as-of-view.mjs`](../../scripts/validation/as-of-view.mjs). This is offline tooling under `scripts/`, which the site build excludes. It makes no network calls and is not in the request path. Tests: [`test/walk-forward.mjs`](../../test/walk-forward.mjs) on a synthetic archive.

Input is archive entries in the `pit-archive/1` format from #245 (session 10). Outcomes and warning metrics come from #249 ([outcomes.md](outcomes.md)). Output is a `walk-forward-report/1` document. Results are **historical evaluation, not forecasts**.

## Guards

| Guard | How |
| :--- | :--- |
| Look-ahead | Models, fits and regime classifiers receive only a view at the decision time. Reading an entry ingested after that time, or observed after it, throws `LookAheadError` naming the record, its ingestion and observation times, and the decision time. Restatements ingested later are invisible to earlier decisions. |
| Fitting | A fold's parameters are fitted on a view that ends at its training end. The test window must start after an embargo, and the embargo must be at least the outcome horizon. Folds move forward in time. |
| Survivorship | The universe at each decision date is the archived membership known at that date, including subjects that later ended. Each fold reports how many such subjects it contains. A `survivors_only` mode exists only to show the bias and is labelled in the report. |
| Thin cells | A class × regime cell below the minimum subjects or events (pending baseline measurement) is `insufficient` and carries no metric. |
| Regimes | Definitions must be versioned and `frozen` before a run. Their hash (version, labels, classifier source) is part of the report version. |
| Reproducibility | `report_version` hashes the harness, outcome definitions, model id/version/params hash, regimes, folds, windows and minimums. `content_hash` hashes the canonical report. Rerunning on the same export, in any delivery order, gives the same bytes. |
| Language | Report text is linted against forward-looking and guarantee phrases. |

## Attribution of events to cells

An event counts in every class × regime cell in which the subject had a decision within the horizon before the event's start. Abstentions are counted per cell and never as correct silence. Warnings follow the model version's stated rule (here: severity at or above a threshold, deduplicated per subject).

## Open items

- Real exports: need #245 on `main`. Once its `validation/lib/pit-archive.js` lands, the view will wrap `knownAt(…, { onRead })`, so both use one guard.
- Baseline comparison (#251) attaches to the report's `baselines` field.
- Storing reports as immutable artifacts referenced from the registry (#176) comes with the first real report.
