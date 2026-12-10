# Model history, coverage history and revision log: records and rules (#252)

Status: draft. This covers the record format, fixture and validator slice (session 10).

Not covered here:
- pages and navigation (#116, #108);
- routes (`/api/v1/models/history`, `/coverage/history`, `/revisions`);
- registry storage (#176);
- snapshots (#179);
- coverage measures (#111).

Implementation: `validation/lib/history.js`. Fixture (synthetic): `validation/fixtures/history/records.mjs`. Tests: `test/validation-history.mjs`.

## Model history period

```
{ subject_type, class, version, status, effective_from, effective_to,
  effective_date_status: recorded | not_recorded, summary, validation_report }
```

- **`status`:** uses the #176 lifecycle words, shown with public labels: `shadow` (Shadow), `canary` (Canary), `active` (Current), `retired` (Superseded), `rolled_back` (Rolled back).
- **Reinstated versions:** a version that comes back, for example after a rollback, gets a new period.
- **Tiling:** dated periods for one subject type and class tile the timeline. Each `effective_to` (exclusive) equals the next `effective_from`. There are no gaps and no overlaps, and there is exactly one open period, the current one.
- **Unrecorded dates:** periods whose dates were never recorded show "Not recorded". They are never invented and are excluded from tiling.
- **Validation summary:**
  - No report: "No validation report yet".
  - Below the minimum event count: "Insufficient", with counts and no metric.
  - Otherwise: the metric with its horizon, data range, event count, model version and report hash.

## Coverage history row

```
{ snapshot_date, cohort, chain, status: complete | unknown, eligible, rated,
  withheld: { reason: n }, excluded, unranked, entity_coverage, cap_weighted_coverage,
  reason?, served_cohort_date? }
```

- **Complete rows:** `rated + Σ withheld + excluded + unranked = eligible`.
- **Failed crawl:** the row is `unknown`, with null counts and a reason, and never zero. `served_cohort_date` names the last complete cohort, which stays published.

## Revision

```
{ revision_id, revised_at, snapshot_date, subject, field, superseded_value, new_value,
  reason: data_correction | source_restatement | model_rollback, explanation, rolled_back_version? }
```

- **Superseded value:** always kept.
- **Rollback:** a `model_rollback` revision must match a `rolled_back` period in the model history, so a rollback appears in both logs.

## One renderer

`renderHistory(records)` builds the API JSON and the HTML fragment from the same display rows:
- **Tables:** `<table>` with `<caption>` and `<th scope="col">`, escaped values, and "Recording began …" stated.
- **Parity test:** reads the HTML back and compares it with the JSON field by field.
- **Not covered:** keyboard and 390px checks belong to the page owner's browser suite.

## Existing wallet model

`walletHistoryFromMethodology` turns the `methodology.md` §1.9 "Version history." paragraph into periods. The text round-trips exactly, and the current period equals `SCORE_MODEL_VERSION`. The methodology paragraph stays until the generated history reproduces it. The existing `test/facts.mjs` pin is unchanged.

## Copy lint

`lintHistoryCopy` flags guarantee, forecast and prediction wording, "risk-free", "will (not) default/fail/depeg…" and "N% accurate". A negated phrase such as "not a forecast" or "no guarantee" is allowed.

## Remaining #252 acceptance

- Real records from the registry (#176), snapshots (#179) and coverage measures (#111).
- Public pages and API routes.
- The validation dashboard page per class.
- Browser accessibility checks (keyboard, 390px).
