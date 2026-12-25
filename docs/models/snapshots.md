# Published risk snapshots and reconstruction

Status: draft (#179). Schema: [`migrations/0021_risk_snapshots.sql`](../../migrations/0021_risk_snapshots.sql) (slot requested on #200). Library: [`worker/lib/snapshot.js`](../../worker/lib/snapshot.js). Read handlers: [`worker/handlers/snapshots.js`](../../worker/handlers/snapshots.js), routed through the `/api/v1` dispatcher. Tests: [`test/snapshot.mjs`](../../test/snapshot.mjs) on a synthetic 25-subject cohort.

## Publication job

`runPublicationJob` performs these steps for each cohort subject:
1. Resolve the class's active, gate-passed model version (#176, #186).
2. Read the subject's stored features as of the run (#175).
3. Evaluate dimensions with the version's evaluator.
4. Apply bands and abstention (#178).
5. Record a deterministic evaluation.

`publishCohort` then validates the whole cohort: exactly one item per subject, a primary reason on every withheld item, direction and horizon on every rating, each item agreeing with its stored evaluation, and at least one stored input behind every rating (`rating_without_inputs`). Only a valid cohort is written. The snapshot row, its items and the pointer event that makes it current go in one batch.

`runPublicationJob` refuses an unreadable as-of (`as_of_invalid`) and a publication time before the as-of (`published_before_as_of`). An accepted, unresolved, material contradiction withholds the dimension it names; see [evidence-items.md](../data-contracts/evidence-items.md).

`runPublicationJob` refuses an unreadable as-of (`as_of_invalid`) and a publication time before the as-of (`published_before_as_of`). An accepted, unresolved, material contradiction withholds the dimension it names; see [evidence-items.md](../data-contracts/evidence-items.md).

A run that fails validation is recorded as `failed`. It is never readable as a snapshot and can never become current (trigger). The previous snapshot stays current and is reported as `current_but_aged` with its age.

## Current pointer

- A new snapshot becomes current only when its as-of is not older than the current snapshot's. A late re-run for an earlier as-of, or a revision of a snapshot that is no longer current, is published and readable but does not move the pointer.
- Re-running a job whose snapshot already exists is a no-op. It never moves the pointer, so a rollback is not undone by the next re-run.
- The pointer event is a compare-and-swap inside the publication batch. If another writer moved the pointer between the read and the batch, the batch fails as a whole and the call throws `pointer_moved_concurrently`. Snapshot, items and pointer are all rolled back.
- `repointCurrent(db, cohort_id, snapshot_id, { reason, actor_role, at, commit? })` is the only way back to an older snapshot (rollback of a bad publication). It requires a reason and an actor role. It refuses a failed, unknown, other-cohort, already-current or integrity-failing snapshot, and it uses the same compare-and-swap. `commit(statements, record)` lets the caller write an audit row in the same batch. The pointer row stores the kind, reason and role. On a database where migration 0047 is not applied, they are kept only in the returned record and in that audit row.

## Immutability and revisions

Snapshots, items and pointer events refuse `UPDATE` and `DELETE`. Readers also check what they read. `currentSnapshot`, `getSnapshot`, `getItem` and `reconstruct` recompute each item hash from its stored item and the content hash from the item hashes in publication order. They also compare the item count with the recorded `coverage.subjects`. On a mismatch they answer `integrity_error` (HTTP 500, `no-store`) and serve no item. This covers rows the 0021 schema still accepts from raw SQL: an item appended to a published snapshot, or a partial snapshot made current. Migration [`0047`](../../migrations/0047_risk_snapshot_integrity.sql) refuses both at the database; the readers keep checking. A correction is a new snapshot with `revision_of` and a `revision_reason`. The original stays readable as published, and readers see `superseded: true` with the revision's id. Ids are content hashes, so rerunning the same inputs yields the same snapshot and adds no rows. A corrected issuer or class mapping is such a revision (`revision_reason: issuer_mapping_corrected`): the revised item carries the corrected class and that class's model, and the original item still reconstructs from its own lineage.

## Readers (`/api/v1` routes)

`worker/handlers/snapshots.js` implements these and answers `null` for any other path, like the other `/api/v1` handlers. They are routed: the four rows are in `V1_ROUTES` and the dispatcher order (`worker/handlers/v1/index.js`) and in the client route list (`assets/js/api-client.js`). The handler reads `env.HEALTH_DB`, like the other `/api/v1` reads (owner decision 2026-12-16 on #179; earlier drafts read `env.DB`). The promotion of their four `docs/contract-index.json` rows (planned → implemented) is handed to session 03 as `docs/handoffs/2026-12-16/S11R-snapshots-contract-index.patch`. The bodies keep this handler's own shape, not the `/api/v1` read envelope; that ruling stays with session 03 ([`read-api-v1.md`](../data-contracts/read-api-v1.md#risk-snapshot-reads-179)). Reads are signed-out: no cookie, session or key is read.

| Route | Returns |
| :--- | :--- |
| `GET /api/v1/snapshots/latest?cohort=…` | Current snapshot: `current`, `current_but_aged` or `no_snapshot_yet`, with age |
| `GET /api/v1/snapshots/{id}` | Snapshot and items as published, plus the superseded marker; `unknown_id` |
| `GET /api/v1/snapshots/{id}/items/{subject_type}/{subject_id}` | One item: snapshot id, as-of, published-at, model version, class label, coverage (value, sources, history days; null if withheld before evaluation), dimensions, reasons, evidence links, stable URL; `item_withheld`, `subject_not_in_cohort` |
| `GET …/reconstruct` | The observation → feature → evaluation chain, the item's `as_of`, recomputed values, `equal`, the published `item_hash` and `content_hash`, `recomputed_item_hash` and `hash_equal`; `evaluator_unavailable` (503, `no-store`) |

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

The comparison is reported twice. `equal` compares the values (state, overall, dimensions, reasons). The hash comparison ties the recomputation to what was published: the response echoes the stored `item_hash` and the snapshot's `content_hash` (both verified before anything is recomputed, `integrity: "verified"`), rebuilds the stored item with the recomputed values in place of the published ones, hashes it exactly as publication did (`recomputed_item_hash`) and reports `hash_equal`. A changed input gives `equal: false` and `hash_equal: false` while still naming the published hash.

The chain carries each input's lineage end to end (#175): per feature, its observations with source, source class and observed and ingested times; `age_seconds`; the window start, end and sampling (gaps included); the disagreement record (values by rank, spread, tolerance, rule, resolution); missingness by source; and the evaluation's resolved weights and per-dimension top features. `test/snapshot.mjs` follows one value with two disagreeing sources and one unavailable source from its observations to the published item.

Evaluators are looked up by model family. The handler's default registry is `SNAPSHOT_EVALUATORS` (`worker/lib/risk-cohort.js`), which holds `protocol-token-risk` today. An item whose family has no evaluator answers `evaluator_unavailable` (HTTP 503, `no-store`) with the family id; it is never an uncaught error.

Some items were withheld before any evaluation, because no usable model version existed. They have no chain and no values to recompute. For these, `reconstruct` re-derives the withholding from the registry as of the item's as-of: the version's subject types, whether the family had an active version for the class then (`model_transitions`), and the class gate state then (`class_gate_events`). It answers `basis: "registry_as_of"` with that re-derived reason, and `equal` is true only when the reason matches the published one. It no longer answers `equal: true` without checking. Its hash comparison rebuilds the item with the re-derived reason. The reviewer export (`evidenceExport`) of such an item carries the same registry facts as `withholding` (subject type, the version's subject types, the active version and gate state as of the as-of), and `recomputeFromExport` re-derives the reason from them; an export without them is `withholding_basis_missing`, not equal.

History: 2026-12-09 first draft (#179). 2026-12-14 pointer rules and `repointCurrent`, integrity checks on read, lineage evidence links, re-derived reconstruction of withheld items, read-time payload tags. 2026-12-16 hash comparison on reconstruct, default evaluator registry and `evaluator_unavailable`, withholding basis in the export, #175 end-to-end lineage check.
