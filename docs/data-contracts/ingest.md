# Data contract and decision: asset ingestion job (#144)

Module: `worker/handlers/ingest.js`. Adapters: `worker/lib/ingest-adapters.js`. Table: `ingest_staging` (migration `0026`). Tests: `test/ingest.mjs`.

## Separation from wallet jobs

| | Ingestion | Wallet re-score | Alert scan |
|---|---|---|---|
| Trigger | `*/30 * * * *` | `*/15 * * * *` | `*/5 * * * *` |
| Job name (`job_runs`) | `ingest` | `rescore` | `alert-scan` |
| Budget variable | `INGEST_SUBREQUEST_BUDGET` (default 30), `INGEST_MAX_PAGES` (50) | `RESCORE_SUBREQUEST_BUDGET` | per-run rule cap |
| State | `job_checkpoints` job `ingest`, one row per `<source>:<partition>` | `work_items` job `rescore` | `job_checkpoints` job `alert-scan` |

- No budget object is shared. Each job runs in its own `waitUntil` promise with its own catch, so an ingestion failure cannot change a re-score tick (tested by firing both together).
- A wallet scan never writes `ingest_staging`. The test checks that only `ingest.js` contains a writer, and that a wallet-score request leaves the table empty.

## Switches

- `INGEST_ENABLED` must be `"1"`; `wrangler.jsonc` ships `"0"`. While it is off, each tick records a `skipped` run.
- If `ENVIRONMENT` is set to anything other than `production`, the job refuses to run (`skipped: non_production`), so a preview or branch deployment bound to the production database cannot ingest into it (#80). Set `INGEST_ALLOW_NON_PRODUCTION=1` only for an isolated database.
- `INGEST_SOURCES` is a JSON list of `{ source_id, adapter, partitions, enabled }`. The first real sources are chosen by #111.

## Adapter interface

`fetchObservations(source, partition, cursor, { fetch, now })` returns `{ observations, nextCursor, asOf, status, reason, subrequests }`.
- `status` is `ok`, `empty` (a verified empty page), `partial` (some rows invalid) or `unavailable`.
- A source error is returned as `unavailable` with a reason (`timeout`, `http_<code>`, `malformed`, `network`). It is never thrown, and never turned into an empty page.

## Partition states

`never_ingested`, `fresh`, `partial`, `unavailable`, `disabled` (`ingestStatus()`).
- An `unavailable` partition keeps its cursor, so the same page is retried next tick.
- It also keeps `last_complete_as_of`. Rows already stored stay readable with their original `observed_at`.

Run outcomes:
- `ok`;
- `partial`: some partitions are unavailable or partial;
- `failed`: every attempted partition is unavailable;
- `skipped`;
- `aborted`: the budget ran out; `resume_after` names the partition, and the checkpoint holds its next page.

## Idempotency

Writes are `INSERT OR IGNORE` on `(source_id, subject_id, quantity, observed_at, value_key)`. Replaying a tick changes no row counts, and a restated value becomes a new revision row with its own `ingested_at`. It never overwrites the earlier one. Checkpoints advance by compare-and-set (`advanceCheckpoint`), so two concurrent ticks cannot both advance a partition.

## Decision: cron + D1 first, Queues later

- **Now.** Ingestion for the first 25 assets runs on this cron trigger and the D1 checkpoints. No new binding is needed. See `docs/architecture/data-plane.md`, #193: Queues is an M1 component with this interim path.
- **When to move to Queues.** The criteria are *to be set after baseline measurement* (#203):
  - the measured ingestion lag per partition against the freshness budgets (#146);
  - the share of ticks ending `aborted`;
  - the subrequests per tick against the confirmed per-invocation limit.
- **Not precluded.** This design does not rule out a separate Worker script. The job only needs `HEALTH_DB` and its adapters.

## Not yet covered

- Item 4: wallet scans reading stored observations when they are fresh. That needs the observation tables of #111 / #110. Today scans keep their live lookups and write nothing here.
- The real write path into those tables (#111 / #110).
