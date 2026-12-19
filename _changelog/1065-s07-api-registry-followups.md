## Unreleased — Read API and registry follow-ups (#1065)

- **Lifecycle is never null (#157):** `directoryItem.lifecycle` is required and limited to the `registry_assets.status` values. `test/v1-payloads.mjs` reads the nullable fields from the schema and requires a null reason for every null in every pinned directory item.
- **No full scans in registry reads (#149):** EXPLAIN checks cover `resolveTicker`, `nameAt`, `relationshipsAsOf`, `resolveAsset` and the crosswalk. `resolveAsset` scanned the whole event log; it now also filters on `subject_id`, which every writer sets equal to `row_ref` for asset events, and searches `idx_registry_events_subject`.
- **Source ids on ranking rows (#166):** each row's `inputs` adds `price_source_id`, `price_observed_at`, `supply_source_id`, `supply_observed_at`, `fx_source_id` and `fx_observed_at`, read from the cited observation rows. `test/read-api-v1-caps.mjs` walks every ranked row's ids to the stored observations.
- **Reorder and replay at the API stage (#168):** `test/cap-scenarios-api.mjs` rebuilds the depeg world shuffled, reversed and with every event delivered twice, and requires the same published output; a mutant world must differ.
