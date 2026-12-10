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

## Change log: what changed and why

`buildChangeLog(periods, manifests, why)` in `validation/lib/history-ledger.js` produces one entry for each transition between consecutive dated periods of a subject type and class. Rollbacks and reinstatements count as transitions.

```
{ transition: "<from>→<to>", effective_from, to_status, manifest_hash_before, manifest_hash_after,
  sections: [top-level manifest keys changed], changes: [{ path, change: added|removed|changed, before, after }], why }
```

- **What changed** is computed from the published version manifests (parameters, dimension lists, sources) and is never typed by hand. Key order does not matter.
- **Why** is author text. It is refused when:
  - it is missing;
  - it fails the copy lint;
  - it does not name every changed top-level section;
  - the diff is empty and the text does not say "no substantive change".
- **Missing manifest:** a version without one is reported (`manifest_missing`), not skipped.
- **Hashing:** each entry pins both manifest hashes, and the whole log has a `change_log_hash`.

## Permalinks

A history permalink names a record **and** the hash of the exact content shown:

```
/history/<kind>/<id>@<first 12 hex of sha256 content hash>      kind: model_period | coverage_row | revision | change_entry
```

The href shape is a proposal for the route owners (#108/#116). This slice does not add the route.

- **Record ids** come from identifying fields only: `subject_type.class.version.effective_from`, `cohort.chain.snapshot_date`, `revision_id`, and `from..to`.
- **The ledger** (`createLedger`) is append-only.
  - Redelivering identical content is a no-op.
  - New content under an existing id adds a version.
  - Publications out of order are refused.
- **Resolving** returns exactly one of:
  - `found`: the pinned content, with `superseded_by` when a newer version exists;
  - `tombstoned`;
  - `hash_mismatch`: the id exists but the hash does not. The latest content is **never** substituted silently;
  - `not_found`;
  - `bad_permalink`.

## Tombstones

```
{ kind, id, tombstoned_at, reason: published_in_error | superseded_by_correction | licence_withdrawn | subject_removed,
  explanation, replaced_by?, last_hash, hashes: [...], content_shown }
```

- **Explanation:** required and linted.
- **`superseded_by_correction`:** requires `replaced_by`, which must be a permalink. A correction gets a new id.
- **Final:** a tombstoned id cannot be republished.
- **Resolving a tombstoned permalink** gives the tombstone, never a 404 and never the replacement's content.
- **Content shown:** only when `content_shown` is true. It is false for `licence_withdrawn` and for any storage class other than `full` (#245 `storage_class`: `internal`, `hash_only`). The hashes are always kept for audit.
- **Export:** the ledger exports as a canonical, hashed document, tombstones included.

## Copy lint

`lintHistoryCopy` flags guarantee, forecast and prediction wording, "risk-free", "will (not) default/fail/depeg…" and "N% accurate". A negated phrase such as "not a forecast" or "no guarantee" is allowed.

## Remaining #252 acceptance

- Route handlers for the permalink shape, and storage of the ledger (route owners and #176).

- Real records from the registry (#176), snapshots (#179) and coverage measures (#111).
- Public pages and API routes.
- The validation dashboard page per class.
- Browser accessibility checks (keyboard, 390px).
