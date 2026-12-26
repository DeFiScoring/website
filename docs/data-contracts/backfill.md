# Data contract and runbook: backfill (#145)

Module: `worker/lib/backfill.js`. It runs inside the ingestion tick (`worker/handlers/ingest.js`, #144). Tests: `test/backfill.mjs`. No migration beyond `0016` (job state) and `0026` (staging).

## Model

- **Backfill.** One source, its partitions and a page window. The plan and its status live in `job_checkpoints` (job `backfill`, partition `plan:<id>`).
- **Partition.** A checkpoint (`<id>:<partition>`) holds the next page, `pages_done`, `rows`, `gaps`, `rewinds` and the last block read. A work item (job `backfill:<id>`) gives one invocation the lease.
- **Invocation.**
  1. Claims a partition with `claimDue`, a single statement, so two invocations cannot hold the same lease.
  2. Processes at most `pages_per_invocation` pages within its budget, advancing the checkpoint by compare-and-set after every page.
  3. Yields. The partition is due again from the next invocation.

  A throw mid-run leaves the checkpoint at the last completed page. The lease expires after 5 minutes, and the next invocation resumes at that page. A backfill of N pages takes ceil(N / `pages_per_invocation`) invocations plus retries.
- **Sink.** A plan names its sink (`"sink"`), the same ones live ingestion uses; the default is `staging`. An unknown sink is refused (`unknown_sink`), never defaulted. With `"sink": "contract"` (#197) pages go through `applyBatch()` into `observations`:
  - a malformed record is a dead letter, and the backfill ends as `completed_with_gaps`;
  - after a rewind, rows of the replaced blocks are marked `orphaned` and kept.

  `backfillFindings` then also lists `dead_letter` and `orphaned`. A page read again after a rewind counts its dead letters again.
- **Writes (staging).** `INSERT OR IGNORE` keyed on source, subject, quantity, observation time and value:
  - replays, provider retries, out-of-order pages and duplicated pages add nothing;
  - a restated value is a second revision with its own `ingested_at`. Consumers choose by the #111 policy.
- **Gaps.** A page the source cannot serve after `gap_after` attempts is recorded as `{ page, reason, at }` and skipped. The backfill then ends as `completed_with_gaps`. Public series show such a window as `unavailable`, never interpolated.
- **Reorg hook.** On a chain-derived page (one with `block`), a `parent_hash` that differs from the stored block hash rewinds the partition by `rewind_pages`, and the rewritten pages are idempotent. A re-delivered block and the page after a gap are not treated as reorganisations. Finality depth is #115.
- **Shared budget.** The backfill runs after forward ingestion in the same tick, on the budget forward left over, capped by `BACKFILL_SUBREQUEST_BUDGET` when that is set. Forward ingestion is never starved.

States:
- **Backfill:** `planned`, `running`, `paused`, `completed`, `completed_with_gaps`, `cancelled`, `failed`.
- **Partition:** `pending`, `leased`, `done`, `gap`, `rewound`, `invalid_cursor`. A partition is `invalid_cursor` when its checkpoint is missing or unreadable, or holds a page that is not a decimal integer ≥ 1. That partition is never resumed by guessing: it does not restart from page 1 and does not skip. Its work item is parked (`failed_parked`, `invalid_cursor:<problem>`) for an operator. The other partitions continue, and the plan does not complete. An adapter or storage throw fails only its partition (`failed_retryable`, `partition_threw`, retried with backoff). It never fails the ingestion tick that carries forward ingestion's result.

**Spec validation.** `specProblems(spec)` runs before any dry run, plan or audit row. It returns stable reasons:

| Reason | Meaning |
|---|---|
| `invalid_id` | the id is not valid |
| `missing_source_id` | no source id |
| `missing_adapter` | no adapter named |
| `unknown_adapter` | not in the registry |
| `unknown_sink` | a sink is named and is not registered |
| `missing_partitions` | no partitions listed |
| `empty_partition` | a partition name is empty |
| `duplicate_partition` | a partition is listed twice |
| `invalid_pages_hint` | not an integer of at least 1 |
| `invalid_pages_per_invocation` | not an integer of at least 1 |
| `invalid_gap_after` | not an integer of at least 1 |
| `invalid_rewind_pages` | not an integer of at least 0 |

`planBackfill` throws `backfill: invalid spec: <reasons>`, and `POST /api/admin/backfill` answers `400 { error: "invalid_spec", reasons }`. Nothing is written in either case.

## Runbook

1. **Plan.** Use `POST /api/admin/backfill` or call `planBackfill(env, { id, source_id, adapter, sink, partitions, pages_per_invocation, pages_hint, gap_after, rewind_pages })`. It returns a dry run with the partitions, estimated calls and invocations per partition. Planning the same `id` twice changes nothing.
2. **Start.** Call `controlBackfill(env, id, "start")`. The backfill runs on the `*/30` ingestion tick, and only while `INGEST_ENABLED=1`. A plan whose `source_id` is set `enabled: false` in `INGEST_SOURCES` makes no provider call: the tick reports it `skipped: "source_disabled"` and the plan stays `running` with its checkpoints untouched. A source that is absent from `INGEST_SOURCES` gets no backfill call either (owner decision, 2026-12-14): the plan is reported `skipped: "source_not_configured"` and stays `running` until the source is listed again. To run a backfill for a source with no forward schedule, list it with `"partitions": []` (no forward work, backfill allowed).
3. **Monitor.** `backfillReport(env, id)` gives the status, plus next page, pages, rows, gaps and rewinds per partition. `job_runs` rows for `ingest` carry the backfill'srequests and rows. A tick in which a partition failed is recorded `partial`, or `failed` when nothing else worked; it is never `ok`. `rows` in the report is a lower bound: rows whose write succeeded but whose answer was lost are in the database and are not counted. Count the observations when the exact number matters.
   `GET /api/admin/health` (admin only) adds `backfills`: the 20 most recently updated plans, each with `id`, `status`, `partitions_done`, `partitions_total` and `gaps` (from `backfillReport`). It is `null` on a schema without `job_checkpoints` and never fails health (#148). Test: `test/admin-backfill.mjs`.
4. **Pause or resume.** Call `controlBackfill(env, id, "pause" | "resume")`. A pause takes effect at the next invocation.
5. **Cancel.** Call `controlBackfill(env, id, "cancel")`. Rows already written stay; they are append-only and keyed.
6. **Verify completeness.** The status should be `completed`, or `completed_with_gaps` with every gap listed and its reason. `exportRows(env, source_id)` gives a deterministic export to compare two runs byte for byte.

Rollback: pause every running backfill and revert the handler. A later re-run is safe.

## Approval-scan cursor

The cursor is durable in D1 (`job_checkpoints`, job `approval-scan`, partition `<chainId>:<wallet>`), and KV holds a write-through copy under the old key.
- A read goes to D1 first. A legacy KV-only value is migrated to D1 once.
- A KV loss resumes from D1 instead of re-bootstrapping at the chain tip, which used to skip every approval since the last scan silently.
- Two writers from the same read cannot both advance.
- Without the job-state tables, the old KV path is used. Test: `test/approval-cursor.mjs`.

## Admin endpoints

Admin session only. Each write appends an `admin_audit_log` row (`backfill.plan`, `backfill.start`, …). Test: `test/admin-backfill.mjs`.

| Method and path | Effect |
|---|---|
| `POST /api/admin/backfill` | plan (body: the spec); `?dry_run=1` only reports |
| `GET /api/admin/backfill/:id` | completion record |
| `POST /api/admin/backfill/:id/start`, `/pause`, `/resume`, `/cancel` | transition; 409 when not allowed from the current status |
