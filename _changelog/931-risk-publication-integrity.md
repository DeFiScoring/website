## Unreleased — risk publication integrity: class binding, tampered parameters, undated inputs, missingness, export recompute (#931, #174, #175, #176, #178, #183)

Audit fixes found on `main` `580e24bb`. These are fail-open paths in the gated risk-publication library.

- **#176 class binding.** `resolveForEvaluation` used to skip the class check when the subject had no class label, so a null class resolved a class-bound version as `found`. Any class difference now returns `subject_mismatch`.
- **#176 refuse and alert.** `parameter_hash_mismatch` is an integrity status (`INTEGRITY_LOOKUP_STATUSES`). The item is still withheld as `class_model_not_ready`, with nothing evaluated under the edited parameters. `runPublicationJob` now also returns `integrity_alerts`. The abstention contract is unchanged.
- **#178 undated inputs.** An assessed required dimension with no parseable `as_of` is stale (`input_stale`). Before, `decideFor` replaced a missing date with the publication time, so an undated input read as fresh. Reconstruction and the export recompute no longer substitute a date either.
- **#178 contract codes.** `pending_review` is no longer stored as an `abstention_reason`. A pending-review hold is a `complete` evaluation. `evaluationStatus` is shared by publication and shadow runs.
- **#174 and #175 missingness.** Evaluation `coverage_json` now keeps the `required`, `observed` and `missing` factor lists from the coverage record (`evaluationCoverage`), as `0020_risk_lineage.sql` documents.
- **#183 export recompute.** For an item withheld before evaluation, `recomputeFromExport` used to echo the published outcome, so any content "reconstructed". It now returns `equal: null` and `status: not_reconstructable_from_export`. That withholding is re-derived from the registry, as before.
- **First-25 packet regenerated.** `body_sha256` changed from `c544d5f8…` to `cc413a0d…`. No rating, state or reason code changed. The changes are the reconstruction flags (24 items, both runs) and the content hashes of 13 repository-records items whose non-assessed dimensions now carry `as_of: null`.
- **Synthetic evaluator.** `test/fixtures/snapshot-cohort-25.mjs` now dates each dimension by its feature's `window_end`. `test/fixtures/model-history/payload.json` is re-pinned; only ids and hashes changed.
- **Tests:**
  - model-registry 99/99 (+5)
  - asset-bands 116/116 (+4)
  - snapshot 92/92 (+7)
  - risk-cohort-packet 35/35 (+4, one check rewritten)

  Reverting each fix makes its own new checks fail.

No migration, and no change to `test/run.mjs`, `worker/index.js` or workflows.
