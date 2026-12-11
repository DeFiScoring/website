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

## Immutability and revisions

Snapshots, items and pointer events refuse `UPDATE` and `DELETE`. A correction is a new snapshot with `revision_of` and a `revision_reason`. The original stays readable as published, and readers see `superseded: true` with the revision's id. Ids are content hashes, so rerunning the same inputs yields the same snapshot and adds no rows. A corrected issuer or class mapping is such a revision (`revision_reason: issuer_mapping_corrected`): the revised item carries the corrected class and that class's model, and the original item still reconstructs from its own lineage.

## Readers (planned `/api/v1` routes)

| Route | Returns |
| :--- | :--- |
| `GET /api/v1/snapshots/latest?cohort=…` | Current snapshot: `current`, `current_but_aged` or `no_snapshot_yet`, with age |
| `GET /api/v1/snapshots/{id}` | Snapshot and items as published, plus the superseded marker; `unknown_id` |
| `GET /api/v1/snapshots/{id}/items/{type}/{subject}` | One item: snapshot id, as-of, published-at, model version, class label, coverage (value, sources, history days; null if withheld before evaluation), dimensions, reasons, evidence links, stable URL; `item_withheld`, `subject_not_in_cohort` |
| `GET …/reconstruct` | The observation → feature → evaluation chain, recomputed values, and `equal` |

Reads by id are keyed by id (snapshots) or item hash (items) and cached for five minutes: values never change, but a superseded marker (revision) or a model-withdrawn marker (rollback, #185) can appear after publication. Reconstruction results are cached as immutable. `latest` is cached for 60 seconds.

## Reconstruction

`reconstruct` re-reads the item's lineage chain, checks the version's parameter hash, recomputes dimensions with the same evaluator, re-applies `decide()` with the stored decision inputs, and compares the result with the published item.
