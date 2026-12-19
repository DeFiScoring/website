# Published risk snapshots and reconstruction

Status: draft (#179). Schema: [`migrations/0021_risk_snapshots.sql`](../../migrations/0021_risk_snapshots.sql) (slot requested on #200). Library: [`worker/lib/snapshot.js`](../../worker/lib/snapshot.js). Read handlers: [`worker/handlers/snapshots.js`](../../worker/handlers/snapshots.js) (not routed yet). Tests: [`test/snapshot.mjs`](../../test/snapshot.mjs) on a synthetic 25-subject cohort.

## Publication job

`runPublicationJob` performs these steps for each cohort subject:
1. Resolve the class's active, gate-passed model version (#176, #186).
2. Read the subject's stored features as of the run (#175).
3. Evaluate dimensions with the version's evaluator.
4. Apply bands and abstention (#178).
5. Record a deterministic evaluation.

`publishCohort` then validates the whole cohort: exactly one item per subject, a primary reason on every withheld item, direction and horizon on every rating, and each item agreeing with its stored evaluation. Only a valid cohort is written. The snapshot row, its items and the pointer event that makes it current go in one batch.

A run that fails validation is recorded as `failed`. It is never readable as a snapshot and can never become current (trigger). The previous snapshot stays current and is reported as `current_but_aged` with its age.

## Current pointer

- A new snapshot becomes current only when its as-of is not older than the current snapshot's. A late re-run for an earlier as-of, or a revision of a snapshot that is no longer current, is published and readable but does not move the pointer.
- Re-running a job whose snapshot already exists is a no-op. It never moves the pointer, so a rollback is not undone by the next re-run.
- The pointer event is a compare-and-swap inside the publication batch. If another writer moved the pointer between the read and the batch, the batch fails as a whole and the call throws `pointer_moved_concurrently`. Snapshot, items and pointer are all rolled back.
- `repointCurrent(db, cohort_id, snapshot_id, { reason, actor_role, at, commit? })` is the only way back to an older snapshot (rollback of a bad publication). It requires a reason and an actor role. It refuses a failed, unknown, other-cohort, already-current or integrity-failing snapshot, and it uses the same compare-and-swap. `commit(statements, record)` lets the caller write an audit row in the same batch. Until the proposed pointer-event columns land, the reason and role are kept only in the returned record and in that audit row.

## Immutability and revisions

Snapshots, items and pointer events refuse `UPDATE` and `DELETE`. Readers also check what they read. `currentSnapshot`, `getSnapshot`, `getItem` and `reconstruct` recompute each item hash from its stored item and the content hash from the item hashes in publication order. They also compare the item count with the recorded `coverage.subjects`. On a mismatch they answer `integrity_error` (HTTP 500, `no-store`) and serve no item. This covers rows the 0021 schema still accepts from raw SQL: an item appended to a published snapshot, or a partial snapshot made current. The schema-level fix is proposed in [`test/fixtures/snapshots/proposed-risk-snapshot-integrity.sql`](../../test/fixtures/snapshots/proposed-risk-snapshot-integrity.sql) and is waiting for a migration slot. A correction is a new snapshot with `revision_of` and a `revision_reason`. The original stays readable as published, and readers see `superseded: true` with the revision's id. Ids are content hashes, so rerunning the same inputs yields the same snapshot and adds no rows. A corrected issuer or class mapping is such a revision (`revision_reason: issuer_mapping_corrected`): the revised item carries the corrected class and that class's model, and the original item still reconstructs from its own lineage.

## Readers (planned `/api/v1` routes)

| Route | Returns |
| :--- | :--- |
| `GET /api/v1/snapshots/latest?cohort=…` | Current snapshot: `current`, `current_but_aged` or `no_snapshot_yet`, with age |
| `GET /api/v1/snapshots/{id}` | Snapshot and items as published, plus the superseded marker; `unknown_id` |
| `GET /api/v1/snapshots/{id}/items/{type}/{subject}` | One item: snapshot id, as-of, published-at, model version, class label, coverage (value, sources, history days; null if withheld before evaluation), dimensions, reasons, evidence links, stable URL; `item_withheld`, `subject_not_in_cohort` |
| `GET …/reconstruct` | The observation → feature → evaluation chain, recomputed values, and `equal` |

Any of these answers `integrity_error` (500, `no-store`) when the stored snapshot fails the read checks above.

An item's `reasons` holds codes from the abstention contract (`REASONS` in `worker/lib/asset-bands.js`; meanings in [bands and abstention](bands-and-abstention.md)). The first code is the primary reason. The set is closed. Adding a code is a versioned contract change.

| Code | Meaning |
| :--- | :--- |
| `subject_tombstoned` | The subject was merged, migrated or removed. |
| `subject_excluded` | The subject matches an exclusion in the class model card. |
| `subject_model_mismatch` | The model version does not declare this subject type or class. |
| `override_withholding` | An active, expiring override withholds the rating. |
| `class_model_not_ready` | No active, gate-passed model version exists for the class, or its thresholds are not set. |
| `below_onboarding_threshold` | The subject does not yet meet the minimum evidence to be rated. |
| `required_dimension_insufficient` | A required dimension could not be assessed. |
| `sources_in_conflict` | Sources disagree beyond tolerance and the conflict is unresolved. |
| `input_stale` | A required input is older than its maximum age. |

Payload tags are added at read time. They are not in the stored item or its hash, so published hashes are unchanged:
- every `subject` carries `subject_type` and `subject_id` beside `type` and `id`. The library read model (`getSnapshot`, `getItem`) has these too;
- `overall` and each entry of `dimensions` carry `quantity: "risk_severity"` in the handler's response bodies (items and the reconstruct body's `published` and `recomputed`). The library read model leaves them untagged, because reviewers' export recomputation compares `overall` with it byte for byte.

## Evidence links

Every item links `reconstruct`, `evaluation` (when evaluated) and `model`. An evaluated item also has one `observation` link per input observation in its lineage chain, sorted by observation id. Each link carries `observation_id`, `feature_key`, `source_id`, `source_class`, `observed_at`, `ingested_at`, `raw_pointer` and `raw_ref`. When the raw reference names a stored #196 object, the link adds `evidence_object: { ref, state }`, or `null` when nothing is stored under it. When there is no raw reference yet, it adds `raw_ref_pending: true` (#196). Links are not part of `item_hash`. Snapshots published before this change keep their three self-links; their rows are immutable.

Reads by id are keyed by id (snapshots) or item hash (items) and cached for five minutes: values never change, but a superseded marker (revision) or a model-withdrawn marker (rollback, #185) can appear after publication. Reconstruction results are cached as immutable. `latest` is cached for 60 seconds.

## Reconstruction

`reconstruct` re-reads the item's lineage chain, checks the version's parameter hash, recomputes dimensions with the same evaluator, re-applies `decide()` with the stored decision inputs, and compares the result with the published item.

Some items were withheld before any evaluation, because no usable model version existed. They have no chain and no values to recompute. For these, `reconstruct` re-derives the withholding from the registry as of the item's as-of: the version's subject types, whether the family had an active version for the class then (`model_transitions`), and the class gate state then (`class_gate_events`). It answers `basis: "registry_as_of"` with that re-derived reason, and `equal` is true only when the reason matches the published one. It no longer answers `equal: true` without checking.

History: 2026-12-09 first draft (#179). 2026-12-14 pointer rules and `repointCurrent`, integrity checks on read, lineage evidence links, re-derived reconstruction of withheld items, read-time payload tags.
