# Data contract: risk lineage

Status: draft for review by risk research (#175). Schema: [`migrations/0020_risk_lineage.sql`](../../migrations/0020_risk_lineage.sql) (slot requested on #200). Library: [`worker/lib/lineage.js`](../../worker/lib/lineage.js). Tests: [`test/lineage.mjs`](../../test/lineage.mjs).

Every published risk number must trace back: **observation → normalized feature → model evaluation → risk dimension value → published snapshot**. Snapshots are #179 (slot `0021`).

## Records

| Table | One row is | Key fields |
| :--- | :--- | :--- |
| `observations` | One value read from one source for one subject and metric | `metric_key`, `value_text` (exact decimal string), `unit`, `status`, `source_id`, `source_class`, `observed_at`, `effective_at`, `ingested_at`, `raw_pointer` + `raw_hash`, `job_run_id`, `supersedes_id` |
| `features` | A normalized feature computed from observations | `feature_key`, `definition_version`, `value_text`, `unit`, `status`, window (`window_start`, `window_end`, `sampling_json` with expected/present points and gaps), `age_seconds`, `missingness_json`, `disagreement_json` |
| `feature_inputs` | Feature ← observation link | |
| `model_evaluations` | One model version applied to one subject as of a time | `version_id` (registered, past draft, params hash must match the registry), `resolved_weights_json` (the weights applied, not a reference), `confidence_level`, `coverage_json`, `status` (`complete`, `abstained`, `failed`), `abstention_reason`, `output_json` + `output_hash` |
| `evaluation_inputs` | Evaluation ← feature link | |
| `dimension_values` | One risk dimension's output for an evaluation | `dimension_key`, `state`, `severity` (only when `assessed`), `direction` (`higher_is_more_risk`), `horizon`, `top_features_json` |

Every table carries `subject_type`, `subject_id` and a timestamp.

## Rules

1. **Append-only.** Triggers refuse `UPDATE` and `DELETE` on every table, and the library has no such path. A correction is a new row whose `supersedes_id` names the row it corrects.
2. **As-of reads.** `observationsAsOf(as_of)` returns, per source and observation time, the latest row ingested at or before `as_of`. An original and its restatement both stay readable.
3. **Idempotent replay.** Ids are content hashes of the natural key (subject, metric, source, `observed_at`) and content. The same observation delivered twice, in any order or at a different ingestion time, is one row. Replaying a recorded input set adds no rows and changes no bytes. A replay whose output differs for the same inputs is refused as nondeterministic.
4. **Exact decimals.** Values are decimal strings (`-?digits[.digits]`); floats and exponents are refused. A stored feature value is always one of its input strings. Arithmetic is used only to compare spread against tolerance.
5. **Missing is not a value.** A value column is `NULL` unless the status says something was observed (`CHECK`). A neutral placeholder is never persisted; display placeholders are derived at read time.
6. **Disagreement and missingness are recorded.** A cross-source feature lists the absent required sources with their status. When sources disagree beyond tolerance it records the competing values, the spread, the tolerance, the rule and whether it was resolved. Under `withhold` the feature is `conflicting` with no value.

## Status vocabulary

Observations and features use the #119 vocabulary (`observed`, `observed_zero`, `stale`, `partial`, `unavailable`, `insufficient`, `conflicting`), plus `superseded`. Evaluations are `complete`, `abstained` or `failed`. Dimension states follow #178 (`assessed`, `not_applicable`, `insufficient`, `stale`, `conflicting`).

## One query from a number to its evidence

`lineageChain(evaluation_id)` returns the evaluation's resolved weights, coverage and output; each input feature with window, sampling, age, missingness and disagreement; each feature's observations with source, source class, observation and ingestion times and raw-evidence pointer; and the dimension values.

## Open items

- Subject ids are opaque text until #149 / #110 fix the identifier format.
- Raw bodies are referenced by pointer and hash only; placement is #114.
- Row and storage growth for a 25-subject daily cohort is not yet measured (needs #182's real feature set); it will be recorded on #114.
