# Data contract: risk lineage

Status: draft for review by risk research (#175). Schema: [`migrations/0020_risk_lineage.sql`](../../migrations/0020_risk_lineage.sql) (slot requested on #200). Library: [`worker/lib/lineage.js`](../../worker/lib/lineage.js). Tests: [`test/lineage.mjs`](../../test/lineage.mjs).

Every published risk number must trace back: **observation → normalized feature → model evaluation → risk dimension value → published snapshot**. Snapshots are #179 (slot `0021`).

## Records

| Table | One row is | Key fields |
| :--- | :--- | :--- |
| `observations` | One revision of one value read from one source for one subject and metric. Also the D1 store of the #197 ingestion contract | #197: `obs_key`, `series_key`, `revision`, `content_hash`, `supersedes_hash`, `state`, `late`, `envelope_json`. Projected from the envelope: `metric_key` (the dataset), `value_text` (exact decimal string), `unit`, `status`, `source_id`, `source_class`, `evidence_type`, `observed_at`, `effective_at`, `ingested_at`, `raw_pointer` (locator) + `raw_hash` (raw_ref), `job_run_id`, `supersedes_id` |
| `observation_dead_letters`, `observation_attempts` | #197 dead letters and attempt ledger | append-only |
| `features` | A normalized feature computed from observations | `feature_key`, `definition_version`, `value_text`, `unit`, `status`, window (`window_start`, `window_end`, `sampling_json` with expected/present points and gaps), `age_seconds`, `missingness_json`, `disagreement_json` |
| `feature_inputs` | Feature ← observation link | |
| `model_evaluations` | One model version applied to one subject as of a time | `version_id` (registered, past draft, params hash must match the registry), `resolved_weights_json` (the weights applied, not a reference), `confidence_level`, `coverage_json`, `status` (`complete`, `abstained`, `failed`), `abstention_reason`, `output_json` + `output_hash` |
| `evaluation_inputs` | Evaluation ← feature link | |
| `dimension_values` | One risk dimension's output for an evaluation | `dimension_key`, `state`, `severity` (only when `assessed`), `direction` (`higher_is_more_risk`), `horizon`, `top_features_json` |

Every table carries `subject_type`, `subject_id` and a timestamp.

## Rules

1. **Append-only.** Triggers refuse `DELETE` on every table and `UPDATE` on every table but one, and the library has no such path. A correction is a new row whose `supersedes_id` names the row it corrects. The one exception is `observations`, which is the #197 store: the contract marks an earlier revision `superseded`, or a reorged row `orphaned`, and keeps the canonically smaller provenance within one run. A trigger refuses any change to a fact column, and a state never goes back to `current` or out of `orphaned`.
2. **As-of reads.** `observationsAsOf(as_of)` returns, per source and observation time, the latest row ingested at or before `as_of`. An original and its restatement both stay readable.
3. **Idempotent replay.** An observation id is the sha256 of its #197 key (source, subject, evidence type, sub-kind, dataset, effective or observed time) and revision. The same observation delivered twice, in any order or at a different ingestion time, is one row. A different value later is revision n+1. Two different values at one `ingested_at` are refused as ambiguous: the contract dead-letters them and `recordObservation()` throws. Replaying a recorded input set adds no rows and changes no bytes. A replay whose output differs for the same inputs is refused as nondeterministic. The other tables' ids are content hashes of their natural key and content.
4. **Exact decimals.** Values are decimal strings (`-?digits[.digits]`); floats and exponents are refused. A stored feature value is always one of its input strings. Arithmetic is used only to compare spread against tolerance.
5. **Missing is not a value.** A value column is `NULL` unless the status says something was observed (`CHECK`). A neutral placeholder is never persisted; display placeholders are derived at read time.
6. **Disagreement and missingness are recorded.** A cross-source feature lists the absent required sources with their status. When sources disagree beyond tolerance it records the competing values, the spread, the tolerance, the rule and whether it was resolved. Under `withhold` the feature is `conflicting` with no value.
7. **One writer.** Observations are written only through `applyBatch()` in `worker/lib/ingest-contract.js` (#197), over `worker/lib/observation-store-d1.js`. `recordObservation()` builds a #194 envelope from the lineage fields plus the caller's `evidence` (evidence type, licence, locator, raw_ref) and hands it to `applyBatch()`. The envelope's `subject_id` is `<subject_type>:<subject_id>`, because the contract's key has no subject type. `test/observation-store-d1.mjs` runs the contract scenarios against the reference store and the D1 store and requires identical results.

## Status vocabulary

Observations use the #119 and #194 vocabulary (`observed`, `observed_zero`, `stale`, `partial`, `unavailable`, `insufficient`, `unpriced`, `demo`, `conflicting`). For observations, `superseded` is a state, not a status. Features use the #119 vocabulary plus `superseded`. Evaluations are `complete`, `abstained` or `failed`. Dimension states follow #178 (`assessed`, `not_applicable`, `insufficient`, `stale`, `conflicting`).

## One query from a number to its evidence

`lineageChain(evaluation_id)` returns the evaluation's resolved weights, coverage and output; each input feature with window, sampling, age, missingness and disagreement; each feature's observations with source, source class, observation and ingestion times and raw-evidence pointer; and the dimension values.

## Open items

- Subject ids are opaque text until #149 / #110 fix the identifier format.
- Raw bodies are referenced by pointer and hash only; placement is #114.
- Row and storage growth for a 25-subject daily cohort is not yet measured (needs #182's real feature set); it will be recorded on #114.
