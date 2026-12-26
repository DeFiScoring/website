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
| `model_evaluations` | One model version applied to one subject as of a time | `version_id` (registered, past draft, params hash must match the registry), `resolved_weights_json` (the weights applied, not a reference), `confidence_level`, `coverage_json` (`{value, sources}`, plus `required`, `observed` and `missing: [{factor, state}]` when the publication context carries a coverage record), `status` (`complete`, `abstained`, `failed`; a pending-review hold is `complete`, since it is not an abstention code), `abstention_reason`, `output_json` + `output_hash` |
| `evaluation_inputs` | Evaluation ← feature link | |
| `dimension_values` | One risk dimension's output for an evaluation | `dimension_key`, `state`, `severity` (only when `assessed`), `direction` (`higher_is_more_risk`), `horizon`, `top_features_json` |

Every table of this contract carries `subject_type`, `subject_id` and a timestamp. Two kinds of table beside it do not, by design: the #197 collector tables (`observation_attempts` and `observation_dead_letters` describe a fetch, which may fail before any subject is known, and `observations.subject_type` is null for a row written before subjects existed), and `risk_snapshots`, which describes a publication of many subjects; its items carry theirs.

## Rules

1. **Append-only.** Triggers refuse `DELETE` on every table and `UPDATE` on every table but one, and the library has no such path. `INSERT OR REPLACE` would pass both, because SQLite removes the old row without firing the delete trigger; migration 0067 refuses it on these tables and on the model, snapshot, override, coverage and evidence-object tables. A repeated `INSERT OR IGNORE` still changes nothing. A correction is a new row whose `supersedes_id` names the row it corrects. The one exception is `observations`, which is the #197 store: the contract marks an earlier revision `superseded`, or a reorged row `orphaned`, and keeps the canonically smaller provenance within one run. A trigger refuses any change to a fact column, and a state never goes back to `current` or out of `orphaned`.
2. **As-of reads.** `observationsAsOf(as_of)` returns, per observation key (source, subject, evidence type, sub-kind, metric, observed or effective time), the row with the greatest `ingested_at` at or before `as_of`, ties broken by `content_hash`. The choice uses stored ingestion times only, never revision numbers or the `supersedes_id` chain, so it does not depend on the order rows were processed in. An original and its restatement both stay readable. Orphaned rows are never returned.
3. **Idempotent replay.** An observation id is the sha256 of its #197 key (source, subject, evidence type, sub-kind, dataset, effective or observed time) and revision. The same observation delivered twice, in any order or at a different ingestion time, is one row. A different value later is revision n+1. Two different values at one `ingested_at` are refused as ambiguous: the contract dead-letters them and `recordObservation()` throws. Replaying a recorded input set adds no rows and changes no bytes. A replay whose output differs for the same inputs is refused as nondeterministic. The other tables' ids are content hashes of their natural key and content.
   - **Out-of-order arrivals.** The #197 contract numbers revisions in processing order. `recordObservation()` therefore checks the stored revisions of the key first. A new value whose `ingested_at` is earlier than the stored latest revision's is refused (`out_of_order_restatement`), so a late original can never become the current value. A redelivery of a fact already stored, stamped earlier than the latest revision, is a no-op flagged `out_of_order: true`. A value stamped later than the latest revision is an ordinary restatement, including a revert to an earlier value. `test/lineage.mjs` runs all 12 distinct delivery orders of {original, its replay, a correction, a second source}. In every order the value read after the correction is the corrected one, and the feature value and evaluation output hash are the same. The orders fall into exactly two byte-identical outcome classes. When the original is processed first, both revisions are stored. When the correction is processed first, the original is refused, and the as-of window between the original's and the correction's ingestion times has no row for that source. That is an under-report, never a stale value. Both classes only go away when #197 orders revisions by ingestion time (see Exceptions).
   - **References are checked.** `recordFeature()` requires every input observation to exist, to belong to the feature's subject (`subject_type`, and the envelope subject `<subject_type>:<subject_id>`) or to a predecessor subject the caller names in `predecessors` because a registry edge joined it (#512), and to have been ingested at or before `computed_at` (no look-ahead). A superseded feature must exist with the same subject and feature key. `recordEvaluation()` requires `subject_type`, `subject_id`, `version_id`, `params_hash` and `as_of`. Input features must exist, belong to the subject and have been computed at or before `as_of`. A `complete` evaluation needs at least one dimension and non-empty `resolved_weights` that the registered version can apply. That is either per-dimension weights, each a registered dimension with a registered weight (a subset when dimensions drop out), or `{ method }` naming the registered weightless method, optionally with the `dimensions` it combined. `resolvedWeightsFor(params)` builds that value for the publication job.
4. **Exact decimals.** Values are decimal strings (`-?digits[.digits]`); floats and exponents are refused. The value of a cross-source feature is always one of its input strings, and arithmetic is used only to compare spread against tolerance. A return-series feature (`seriesFeature`, #512) is a computed statistic, stored with at most 12 decimals.
5. **Missing is not a value.** A value column is `NULL` unless the status says something was observed (`CHECK`). A neutral placeholder is never persisted; display placeholders are derived at read time. `recordFeature()` also refuses a value with no input observation, or whose inputs all have no value (`feature_value_without_input`), and a feature called `observed` that lists a missing input (`feature_observed_with_missing_inputs`): it is `partial`. An entry with a `flag` names a check that was not made, not a missing input. The library cannot tell whether an input with a value is a relevant one; that is the feature definition's duty.
6. **Disagreement and missingness are recorded.** A cross-source feature lists the absent required sources with their status. When sources disagree beyond tolerance it records the competing values, the spread, the tolerance, the rule and whether it was resolved. Under `withhold` the feature is `conflicting` with no value.
7. **One writer.** Observations are written only through `applyBatch()` in `worker/lib/ingest-contract.js` (#197), over `worker/lib/observation-store-d1.js`. `recordObservation()` builds a #194 envelope from the lineage fields plus the caller's `evidence` (evidence type, licence, locator, raw_ref) and hands it to `applyBatch()`. The envelope's `subject_id` is `<subject_type>:<subject_id>`, because the contract's key has no subject type. `test/observation-store-d1.mjs` runs the contract scenarios against the reference store and the D1 store and requires identical results.
8. **Agreement is exact.** The spread is compared with the tolerance exactly, and a spread equal to it is agreement. Two or more sources without a stated tolerance are refused. An observation dated after the feature's computation time, or whose date cannot be read, is not used. A source's latest observation is chosen by time, whatever offset the time is written in. A source with two different values for its latest time is recorded as `conflicting` and neither value is used.

## Status vocabulary

Observations use the #119 and #194 vocabulary (`observed`, `observed_zero`, `stale`, `partial`, `unavailable`, `insufficient`, `unpriced`, `demo`, `conflicting`). For observations, `superseded` is a state, not a status. Features use the #119 vocabulary plus `superseded`. Evaluations are `complete`, `abstained` or `failed`. Dimension states follow #178 (`assessed`, `not_applicable`, `insufficient`, `stale`, `conflicting`).

## One query from a number to its evidence

`lineageChain(evaluation_id)` returns the evaluation's resolved weights, coverage and output; each input feature with window, sampling, age, missingness and disagreement; each feature's observations with source, source class, observation and ingestion times and raw-evidence pointer; and the dimension values.

## Exceptions

These are known and documented, not silently accepted:

- `observations` has an `UPDATE` path for the #197 state marks and the within-run provenance choice (rule 1). A trigger guards every fact column.
- `observations.subject_type` is nullable (0020), because #197 envelopes from collectors that are not lineage carry no subject type. Every row lineage writes has one, and `recordFeature()` refuses an input whose subject type differs from the feature's. Enforcing it in the schema for rows that `feature_inputs` references needs a new migration slot from S03 (0020 is on `main` and immutable). It is not requested until the owner asks for schema enforcement.
- Revision numbering by processing order is in `worker/lib/ingest-contract.js` (#197, not this contract). Rule 3 (out-of-order arrivals) guards it here. One case cannot be guarded without changing #197: a redelivery stamped later than an earlier delivery of the same fact, processed first. The stored row keeps the later `ingested_at`, so as-of reads between the two times miss it.
- `evaluated_at` defaults to `as_of` when a caller does not pass it. The publication job passes its publication time. `worker/lib/model-change.js` shadow runs do not pass it yet.
- `raw_hash` (the envelope's `raw_ref`) is NULL until #196. Snapshot evidence links mark such observations `raw_ref_pending`.

## Storage growth (measured, synthetic)

Measured with `node --no-warnings scripts/lineage-growth.mjs --days 7` on 2026-12-14, at commit `b3e86605` (lineage and snapshot code) plus the script. The script runs the synthetic 25-subject stablecoin cohort from `test/fixtures/snapshot-cohort-25.mjs` (three observations and two features per subject per day, one publication per day) through the real library and migrations on the node:sqlite D1 shim. The figures are steady state per day (days 2 to 7). A 30-day run gives the same rows and payload per day, and page bytes within 0.4%.

| Table | Rows/day | Payload KiB/day | Pages KiB/day (incl. indexes) |
| :--- | ---: | ---: | ---: |
| `observations` | 75 | 63.7 | 106.0 |
| `observation_attempts` | 75 | 44.8 | 63.3 |
| `observation_dead_letters` | 0 | 0.0 | 0.0 |
| `features` | 50 | 12.7 | 24.0 |
| `feature_inputs` | 75 | 13.3 | 27.3 |
| `model_evaluations` | 25 | 21.8 | 29.3 |
| `evaluation_inputs` | 50 | 8.9 | 17.3 |
| `dimension_values` | 50 | 11.7 | 23.3 |
| `risk_snapshots` | 1 | 0.4 | 0.0 |
| `risk_snapshot_items` | 25 | 64.0 | 103.3 |
| `risk_snapshot_pointer_events` | 1 | 0.1 | 0.0 |
| **lineage (0020)** | 400 | 176.9 | 290.7 |
| **snapshots (0021)** | 27 | 64.5 | 103.3 |
| **total** | 427 | 241.3 | 394.0 |

"Payload" is the summed byte length of the stored column values. "Pages" is SQLite dbstat pages times the page size, for the table plus its indexes. A table that grows by less than a page a day can show 0.0. Neither figure is D1 billed storage. The numbers are for a synthetic model with two features per subject. A real figure needs #182's feature set; per-day rows scale with observations and features per subject. No limit is set from this. It is input for #114.

## Open items

- Subject ids are opaque text until #149 / #110 fix the identifier format.
- Raw bodies are referenced by pointer and hash only; placement is #114.
- The storage figure above is synthetic; #114 decides retention and the cost ceiling from it once #182's feature set exists.

History: 2026-12-09 first draft (#175). 2026-12-14 as-of reads by ingestion time, out-of-order guard and reference checks (rule 3), exceptions, measured synthetic growth.
