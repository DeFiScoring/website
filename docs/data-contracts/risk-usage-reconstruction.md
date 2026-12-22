# Usage measurement and independent reconstruction (S2 #802, S3 #803)

## `worker/lib/risk/review-telemetry.js` (#802)
- `validateEvent` accepts only the documented event types with a tenant, workspace, review id and an ISO time. Free text, wallet addresses (EVM, ENS, Bitcoin and base58) and personal fields are rejected; `scope_hash` must be a `sha256:` digest or an opaque id, `manifest_items` an integer count, and `at` an ISO time. `project` folds only events that pass `validateEvent` and reports the rest as `rejected_events`.
- `project` classifies each review as completed, retrievable, withdrawn or invalid. A valid scoped disposition with a permitted nonempty manifest counts as completed; separate retrievable measurement requires a verification receipt for the same tenant, workspace, review and manifest, not earlier than the disposition. A withdrawn review stays visible in the projection and is not a new valid decision. Projections are per tenant.
- `workspaceWeeks` counts a workspace-week only for an eligible workspace that completed a retrievable review in that ISO week (`weekOf`).
- `applyRetention` drops events older than the retention window, and every event of a deleted workspace.
- `seedExperiments` seeds EXP01–EXP24 as `not_started` with proposed roles, dependency references and uncollected outcomes from the 2026-12-14 study plan. `updateExperiment` requires outcome, dated evidence and decision for completion, or explicit proposed owner and next decision for a blocked record, and `readinessTrace` keeps every transition.

## Review interchange v1 (#803)
- The contract is `validation/reconstruction/contract.md`. Fixtures in the same folder are a JSON envelope, a CSV export with reordered columns, a notification stream with a duplicate, a late old revision and a withdrawal, snapshot retention cases, and a separately written answer key.
- Consumer A (`test/consumers/reader-json.mjs`) reads the envelope. Consumer B (`test/consumers/reader-csv.mjs`) reads the CSV with its own tokenizer and the notification file. They share no code with each other or with `worker/`.
- Both consumers stop on an unsupported major version, keep exact decimal strings, keep a withheld amount as null, acknowledge each successor once, keep history, revert to the prior revision on withdrawal, apply notifications in `(at, event)` order whatever the delivery order, keep a withdrawn revision withdrawn even if its correction arrives later, and classify a snapshot as `full_replay` only when the snapshot, its sources and the method are all retained.
