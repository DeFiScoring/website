# Model history, coverage history and revision log: canonical payload (#252)

Version: `1` (`HISTORY_PAYLOAD_VERSION` in `worker/lib/model-history.js`).

**Ownership:**

- **S08** owns the records and this payload.
- **S10** owns the record rules and the validators (`validation/lib/history.js`, [history-records.md](../validation/history-records.md)).
- **S11** owns the page.
- **S03** owns the routes.

**Fixture:** the canonical payload for the synthetic registry and cohort is `test/fixtures/model-history/payload.json`. `test/model-history.mjs` rebuilds the payload from stored rows and compares it with the fixture byte for byte. It also runs the shape check and S10's validators, and renders the payload with S10's `renderHistory`, comparing the HTML and JSON rows. To regenerate the fixture after a deliberate change, run `UPDATE_FIXTURES=1 node test/model-history.mjs`.

## Builder

```js
historyPayload(db, { families: [{ family_id, class_label }], cohorts: [{ cohort_id, chain }],
                     static_periods, reportFor, as_of })
```

- **Read-only.** The builder reads `model_versions`, `model_transitions`, `model_promotions`, `risk_snapshots`, `risk_snapshot_items`, and the `risk_snapshot_revision_kinds` (0050) and `model_version_reviews` (0045) tables when they exist. It never writes.
- **`static_periods`:** periods that are not in the registry. Today these are the wallet history, produced at build time by S10's `walletHistoryFromMethodology(methodology.md, SCORE_MODEL_VERSION)`. The worker cannot read `methodology.md`, so the page build passes them in. They stay undated (`effective_date_status: "not_recorded"`) and lossless.
- **`reportFor(version_id)`:** returns S09's validation report record (`{ data_range, event_count, model_version, report_hash, status, metric? }`) or null. Nothing is linked unless that lookup returns a record. An `insufficient` report is passed through unchanged, and the renderer shows "Insufficient …, counts only". With no report, the page shows "No validation report yet".
- **`as_of`:** the time the payload describes. Review states use it.

## Payload

```
{ history_payload_version: "1", as_of, scope: { families, cohorts },
  recording_started,            // first stored transition or snapshot date in scope
  model_history: [period],      // S10 period shape + the fields below
  coverage_history: [row],      // S10 coverage row shape
  revisions: [revision],        // S10 revision shape
  checks: { versions_without_period, revisions_without_kind, undated_periods },
  records_hash }                // sha256 of canonical JSON of recording_started and the three lists
```

**Period:** the S10 fields (`subject_type, class, version, status, effective_from, effective_to, effective_date_status, summary, validation_report`) plus:

- `version_id`, `from_at`, `to_at`;
- `card_ref`, the model card link;
- `expected_effect` with `expected_effect_status`. The value comes from the promotion changelog and is `recorded`, or it is null and `not_recorded`;
- `governance`: `{ tier, review_by, review_state, retirement_conditions, review_interval, governance_status }`, from #526 ([tiers-and-review.md](../models/tiers-and-review.md)). A version without a review record shows null values and `governance_status: "not_recorded"`.

**Coverage row:** as defined by S10. The mapping is described in "Coverage mapping" below.

**Revision:** the S10 fields plus `reason_status` (`recorded` or `not_recorded`), `snapshot_id` and `revision_of`. A `model_rollback` revision also carries `rolled_back_version`, the version string of the withdrawn version, which matches a `rolled_back` period.

**Shape:** `HISTORY_PAYLOAD_SHAPE` and `payloadShapeProblems(payload)` define the shape. Consumers can run the check before rendering.

## Routes

Served by `worker/handlers/v1/history.js` in the shared `/api/v1` envelope. `data` holds `history_payload_version`, `as_of`, `recording_started`, `records_hash` and one list:

| Route | Parameters | List |
| --- | --- | --- |
| `GET /api/v1/models/history` | `family` | `model_history` |
| `GET /api/v1/coverage/history` | `cohort`, `limit` (1 to 31 dates), `before` (a date) | `coverage_history` |
| `GET /api/v1/revisions` | `cohort`, `limit` (1 to 5 revisions), `before` (a snapshot id) | `revisions` |

- **Same records.** Each list equals the same section of `historyPayload`, which the page renders. `test/model-history.mjs` compares them, whole and page by page.
- **Pages.** The newest page comes first, and records inside a page are in time order. `links.next` is the older page. The limits keep one request from reading a cohort's whole history. `records_hash` covers `recording_started` and the records of that page, so it differs from the payload's hash.
- **`chain` is `*`.** A risk cohort is not split by chain, so the row covers all of it.
- **`models/history` also carries what its periods cannot show:**
  - `versions_without_period`: versions that rated items in a published snapshot but were never active, for example a withdrawn canary. Each has its first and last snapshot date.
  - `documented_history`: for `wallet-credit`, the versions described in `methodology.md`, undated. The text is copied in `worker/lib/wallet-model-history.js`, and a test fails when the two differ. Other families have an empty list.
- **`validation_report`** comes from `worker/lib/validation-reports.js`, which the validation page reads too. No report has been published, so it is null for every version today.

## Pages

- `/methodology/history/` calls the three routes in the browser (`assets/js/model-history.js`) and computes nothing.
- `/methodology/validation/` is generated by `node scripts/validation-dashboard.mjs`. It refuses a report without a data range, event count, model version, report hash, baseline comparisons or stability tests, or one that states a metric on too few events.
- To publish a report, add it to `worker/lib/validation-reports.js` and run the script. That needs the review that #248 and #527 require.

`GET /api/v1/coverage` (#167) is a separate resource: coverage of the ranked cohorts.

## Revision reasons

`publishRevision` requires a reason code, `revision: { revision_kind, actor_role, rolled_back_version_id? }`, and stores it in the same batch as the revision. Without one it refuses with `revision_kind_required` and publishes nothing. For a revision published before that rule, `recordRevisionKind(db, { snapshot_id, revision_kind, rolled_back_version_id?, actor_role, at })` records the code later. Both write to the append-only table `risk_snapshot_revision_kinds` (`migrations/0050_revision_kinds.sql`).

- **Codes:** `data_correction`, `source_restatement` and `model_rollback`, which are S10's `REVISION_REASONS`.
- **Rollback:** a `model_rollback` must name a version in the `rolled_back` state.
- **Snapshots unchanged:** `risk_snapshots` stays immutable, and no snapshot hash changes.
- **No kind recorded:** the record shows `reason: null` and `reason_status: "not_recorded"`, and S10's `checkRevisions` reports `bad_reason`. A code is never inferred from the free-text `revision_reason`.

## Coverage mapping (S05 → S10, unchanged; confirmation requested from S10/S11)

- `excluded` = `not_applicable` + withheld with `subject_excluded`.
- `unranked` = 0, because every snapshot item is a cohort member.
- `cap_weighted_coverage` = null. #111 owns that measure.
- A date with only failed runs is `unknown`, with null counts, and names the last complete date.

## Changelog

- **1** (2026-12-14): First version. Adds the payload builder, route bodies, shape check, revision kinds, report links, expected effect, card link and governance fields.
