# Data contract: scheduled review-queue producers

Owner: #235. Library: `worker/lib/review-queue-producers.js`. Migration: `migrations/0053_review_queue.sql`. Tests: `test/review-queue-producers.mjs`.

The job `review-queue` runs on the daily cron (`17 3 * * *`, beside the retention prune and the sanctions refresh). It turns stored review and expiry dates into review-queue items, using the pure producers in `worker/lib/review-queue.js`. It writes one `job_runs` row per run, like every scheduled job (#142, #148).

## Feeds

| Feed | Rows read | Producer | Item type |
|---|---|---|---|
| `inclusion_decisions` | Decisions in force (`superseded_at IS NULL`) with a `review_by` | `evidenceDueRequests` | `evidence_review_due` |
| `risk_overrides` (evidence) | Overrides in force (`active` or `expiring_soon`), by their `review_by` | `evidenceDueRequests` | `evidence_review_due` |
| `external_loss_event_reviews` (#507) | The latest review of each subject, by its `review_by` | `evidenceDueRequests` | `evidence_review_due` |
| `risk_overrides` (expiry) | Recorded, unrevoked overrides | `overrideExpiryRequests`, 14-day notice | `override_expiring` |

Every feed only reads. Overrides are read by this module's own query (`overrideRows`) and state rule (`overrideRowState`), not through `worker/lib/overrides.js`. `worker/index.js` may reach asset-risk modules only under `/api/v1/` (`test/api-legacy-shapes.mjs`), and the job needs only ids and dates. The tests hold the state rule equal to `overrideState()`, and the expiry requests equal to the `listOverrides → toReviewQueueOverrides` path, at 12 instants.

A feed whose table is missing is listed in `feeds_unavailable`, and the other feeds still run. Evidence items (0049) are not on `main` yet; they become another entry in `EVIDENCE_FEEDS` once their table exists.

An expiring override is queued while it still applies, up to 14 days before it stops affecting publications. Its `due_at` is the expiry.

## One item per cause, ever

A cause is `type|subject_id|cause_ref`. The `cause_ref` is the record id plus the date that made it due (`id@review_by`, `id@expires_at`), so a renewed date is a new cause. The job does not raise a cause again once it has produced an item **in any state**. A reviewer who resolved or dismissed the item has decided, and the next daily run must not reopen it. This rule is stricter than `createItem`, which only deduplicates against open or claimed items. Producers that call the reviewer API directly keep `createItem`'s rule.

The job reads only the items whose cause is in the current requests, 90 causes at a time. The history is read in pages of 500 rows.

In the database, the unique partial index `review_queue_items_one_active_cause` still refuses a second open or claimed item for a cause if two runs race.

## Writes

Each new item and its `create` history entry are inserted in one D1 batch, so an item never exists without its entry. The history follows the chain rule of `MemoryReviewerStore.append`:

- `entry_hash` = sha256 of the canonical JSON of `{ seq, ref, prev_hash, entry }`, where `ref` is `item:<id>`;
- the first `prev_hash` is `sha256:` followed by 64 zeros.

If another writer took the next `seq`, the batch fails and is retried from the new head, up to three times. History rows cannot be updated or deleted, and items cannot be deleted.

A run creates at most 200 items. A run that stops at that cap reports `outcome: "aborted"` and `capped: true`, and the next tick continues. `job-lag` reads that as `capped`.

## Result

`{ ok, skipped?, reason?, outcome?, attempted, succeeded, failed, created, already_raised, requests, feeds_unavailable, capped, errors? }`

| Case | Result |
|---|---|
| No `HEALTH_DB` | `skipped`, reason `no_database` |
| 0053 not applied | `skipped`, reason `review_queue_tables_missing`; nothing is read or written |
| An insert failed for a reason other than a duplicate cause | `ok: false` (run `failed`), with up to 10 `errors` |

## Not in this slice

- The reviewer API still uses the in-memory store. A full D1 `ReviewerStore` (reports, incidents, item compare-and-set) remains a separate adapter. It must pass `checkReviewerStoreContract()` and read these same two tables for items.
- Applying migration 0053 to the deployed database is an owner action. Until then, the deployed job records `skipped`.
