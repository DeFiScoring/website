# Usage measurement and independent reconstruction (S2 #802, S3 #803)

## `worker/lib/risk/review-telemetry.js` (#802)
- `validateEvent` accepts only the documented event types with a tenant, workspace, review id and an ISO time. Free text, wallet addresses (EVM, ENS, Bitcoin and base58) and personal fields are rejected; `scope_hash` must be a `sha256:` digest or an opaque id, `manifest_items` an integer count, and `at` an ISO time. `project` folds only events that pass `validateEvent` and reports the rest as `rejected_events`.
- `project` classifies each review as completed, retrievable, withdrawn or invalid. A valid scoped disposition with a permitted nonempty manifest counts as completed; separate retrievable measurement requires a verification receipt for the same tenant, workspace, review and manifest, not earlier than the disposition. A withdrawn review stays visible in the projection and is not a new valid decision. Projections are per tenant.
- `workspaceWeeks` counts completed and retrievable reviews for each eligible workspace and ISO week (`weekOf`). With `startedReviews` it also counts reviews that were started and not completed: failed, partial, unsupported, stale or unknown. Without them that figure is null, not zero. A week that was not observed has no figure.
  - The events only show "partial" (evidence, no valid decision) and "unknown" (scope only). Failed, unsupported and stale come from the state of the report and are passed in as `reports`. They are not stored yet, because that needs a new column.
- `applyRetention` drops events older than the retention window, and every event of a deleted workspace. In the D1 store the window is 180 days (owner decision, 26 December 2026). `expireReviewTelemetry` does this for all members in the daily retention job, also while the writer is off.
- `seedExperiments` seeds EXP01–EXP24 as `not_started` with proposed roles, dependency references and uncollected outcomes from the 2026-12-14 study plan. `updateExperiment` requires outcome, dated evidence and decision for completion, or explicit proposed owner and next decision for a blocked record, and `readinessTrace` keeps every transition.

### The writer (`review-telemetry-writer.js`)
- Off unless `REVIEW_TELEMETRY_ENABLED` is `true` and `REVIEW_TELEMETRY_KEY` has at least 32 characters.
- It writes when a client review is submitted, approved or withdrawn, when its approved report is opened again, or when a new report replaces an approved one. A failed write never changes the answer to the member.
- Every id is a keyed hash. Deleting an account removes the rows of the books that the member owns. If rows exist and the key is missing, the deletion stops before it removes anything.
- Do not replace the key while rows exist: older rows can then no longer be found for a deletion.
- `POST /api/v2/reports/reviews/:id/state` accepts `outcome: { disposition, evidence_items, evidence_permitted }` with an approval. An approval without it is kept and does not count as completed. The review page asks for the disposition only while the figures are on; the answer is optional. It counts the evidence records of the opened file, and `evidence_permitted` is false when the report is withheld or a record was retracted.
- `POST /api/v2/reports/reviews/:id/opened` writes `retrieval_verified` when someone opens the file of an approved report and it matches. It counts once per approval.
- **Before it is switched on:** the privacy page has to name this data (owner), and `REVIEW_TELEMETRY_KEY` has to be set.

## Review interchange v1 (#803)
- The contract is `validation/reconstruction/contract.md`. Fixtures in the same folder are a JSON envelope, a CSV export with reordered columns, a notification stream with a duplicate, a late old revision and a withdrawal, snapshot retention cases, and a separately written answer key.
- Consumer A (`test/consumers/reader-json.mjs`) reads the envelope. Consumer B (`test/consumers/reader-csv.mjs`) reads the CSV with its own tokenizer and the notification file. They share no code with each other or with `worker/`.
- Both consumers stop on an unsupported major version, keep exact decimal strings, keep a withheld amount as null, acknowledge each successor once, keep history, revert to the prior revision on withdrawal, apply notifications in `(at, event)` order whatever the delivery order, keep a withdrawn revision withdrawn even if its correction arrives later, and classify a snapshot as `full_replay` only when the snapshot, its sources and the method are all retained.
