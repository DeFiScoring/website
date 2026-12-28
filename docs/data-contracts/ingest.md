# Data contract and decision: asset ingestion job (#144)

Module: `worker/handlers/ingest.js`. Adapters: `worker/lib/ingest-adapters.js`. Table: `ingest_staging` (migration `0026`). Tests: `test/ingest.mjs`.

## Separation from wallet jobs

| | Ingestion | Wallet re-score | Alert scan |
|---|---|---|---|
| Trigger | `*/30 * * * *` | `*/15 * * * *` | `*/5 * * * *` |
| Job name (`job_runs`) | `ingest` | `rescore` | `alert-scan` |
| Budget variable | `INGEST_SUBREQUEST_BUDGET` (default 30), `INGEST_MAX_PAGES` (50) | `RESCORE_SUBREQUEST_BUDGET` (default 80), `RESCORE_SCAN_COST` (default 80) | per-run rule cap |
| State | `job_checkpoints` job `ingest`, one row per `<source>:<partition>` | `work_items` job `rescore` | `job_checkpoints` job `alert-scan` |

The re-score queue reserves the configured scan cost before taking another
wallet. The offline healthy and faulted scan fixtures used about 63 outbound
HTTP requests per scan before the cap was introduced. A tick stops outbound
wallet reads at its configured budget. If a scan needs another request, it
records `subrequest_budget_exhausted`, saves no score and backs off. A scan
with failed inputs or a score that could not be persisted also backs off.

- No budget object is shared. Each job runs in its own `waitUntil` promise with its own catch, so an ingestion failure cannot change a re-score tick (tested by firing both together).
- A wallet scan never writes `ingest_staging`. The test checks that only `ingest.js` contains a writer, and that a wallet-score request leaves the table empty.

## Switches

- `INGEST_ENABLED` must be `"1"`; `wrangler.jsonc` ships `"0"`. While it is off, each tick records a `skipped` run.
- Unless `ENVIRONMENT` is exactly `production`, the job refuses to run (`skipped: non_production`), so a preview or branch deployment bound to the production database cannot ingest into it (#80). An unset value is refused too, and `wrangler.jsonc` sets none: turning ingestion on in production takes both `ENVIRONMENT=production` and `INGEST_ENABLED=1`, set on the production Worker only. Set `INGEST_ALLOW_NON_PRODUCTION=1` only for an isolated database.
- `INGEST_SOURCES` is a JSON list of `{ source_id, adapter, partitions, enabled }`, with `reads` for the adapter `chain-state`. The first real sources are chosen by #111.

## Adapter interface

`fetchObservations(source, partition, cursor, { fetch, now, env, settings })` returns `{ observations, nextCursor, asOf, status, reason, subrequests }`.
- `status` is `ok`, `empty` (a verified empty page), `partial` (some rows invalid), `unavailable`, or `disabled` (refused before any request).
- `env` is the Worker's, and `settings` is the entry of the source in `INGEST_SOURCES`. A backfill passes neither.
- A source error is returned as `unavailable` with a reason (`timeout`, `http_<code>`, `malformed`, `network`). It is never thrown, and never turned into an empty page.

### The chain-state adapter

`worker/lib/ingest-chain-state.js`, id `chain-state`. It stores contract state at a **final** block. Test: `test/ingest-chain-state.mjs`, on the simulator only.

```json
{ "source_id": "…", "adapter": "chain-state", "sink": "contract", "partitions": ["dep_…"],
  "reads": ["erc20.total_supply", { "read": "timelock.delay", "at": "0x…" }, { "read": "erc20.balance_of", "of": "0x…" }] }
```

- **Partition:** the id of one active row of `registry_deployments`, which gives chain and contract. `at` names another contract, and `of` the holder of a balance.
- **Reads:** shared read names of [chain-state-inputs](chain-state-inputs.md) (#1721). Engines that need one read share one observation. Its `dataset` is the read name, with `@<contract>` and `:<holder>` when given.
- **It stores nothing today.** It needs `INGEST_ENABLED`, the chain reader `on` for family `ingest`, and an approved record row with a source that may be published. The committed record proposes comparison only for this family, and a comparison has nothing to compare with here.
- **Chains:** only one with an approved finality rule (Ethereum, D07 on #208), and only through a node. The managed adapters answer no published read.
- **One block per page.** A page makes two reads, all at the final block, and names number, hash and parent hash. If the hash changes while the page is read, or one read fails or has another form, the page is `unavailable` and nothing of it is stored. So one contract that never answers stops its partition: remove that read. Two pages of a cycle can be at different blocks.
- **Zero:** an observed 0 has the status `observed_zero`. A failed read is never 0.
- **Requests:** a page reserves 30 requests and stops there. With the default budget of 30, a tick reads one page.
- **Same block again:** nothing is written, also when another endpoint answers. The endpoint is named in the locator, which is not part of the fact.
- **Licence:** `unregistered`, which the evidence contract accepts with a warning until #195.

| Reason | Meaning |
|---|---|
| `reader_off`, `reader_shadow_only` | The reader does not serve this family and chain |
| `no_policy` | The chain has no approved finality rule |
| `no_routable_endpoint`, `block_replaced`, `unusable_answer`, … | From the chain reader ([chain-reader](chain-reader.md)) |
| `no_backfill` | The adapter reads the final block of now, so it cannot fill the past |
| `unknown_read:…`, `invalid_read:…`, `duplicate_read:…`, `no_reads`, `unknown_deployment`, `deployment_not_active`, `no_contract_address`, `chain_not_supported` | Refused before any request (`disabled`) |

**Not built.** Contract reads with other arguments: `morpho.market`, `morpho.market_params`, `morpho.position`, `nft.standard`, `pool.v2_ownership`, `pool.v3_position`, `pool.v3_ticks`, `vault.market_config` and `vault.withdraw_queue`. Also reads that differ per contract, event logs, and chain-level facts such as the finality lag.

## Partition states

`never_ingested`, `fresh`, `partial`, `unavailable`, `disabled` (`ingestStatus()`).
- A `disabled` partition is one the source refused before any request: the operator turned it off, its adapter is unknown, or the source gate refused it (`source_disabled:unlicensed`, `source_disabled:redistribution-unrecorded`, ...). It is **not an outage**: it gets no attempt, no backoff and no `failing_since`, it never becomes `exhausted`, and it is not counted as attempted or failed in the run outcome. It keeps its cursor and `last_complete_as_of`. The source monitor (#430) reports an unknown licence the same way, as `licence_unknown`, never as a failing source.
- An `unavailable` partition keeps its cursor, so the same page is retried next tick.
- It also keeps `last_complete_as_of`. Rows already stored stay readable with their original `observed_at`.
- A cycle that ends `partial` (any page in it was partial) is stored but **not promoted**. `last_complete_as_of` stays at the last complete cycle, or `null` if there was none, so freshness and job-lag never treat an incomplete set as current. `last_partial_as_of` records the partial cycle's as-of, and `error` gives the reason. The next complete cycle promotes and clears it.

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

## Retry, empty and resume semantics

These are two different results, and the scheduler never treats one as the other:

| | Exhausted provider | Verified empty |
|---|---|---|
| What happened | requests time out or answer 5xx/429, or the body is malformed | the source answered every page of the cycle, with zero rows |
| State | `unavailable`, then `exhausted` | `verified_empty` |
| Evidence | none: `last_complete_as_of` does not move | yes: `last_complete_as_of` is the source's as-of, `observed_empty_at` is set |
| Next request | after the backoff; exhausted: one probe per cooldown | the next tick, like a fresh partition |

**Backoff.** After a failed page, the partition sets `attempts` and `next_attempt_at`. The delay is `INGEST_RETRY_BASE_SEC` (default 300) × 2^(attempts−1), capped at `INGEST_RETRY_MAX_SEC` (default 6 h). A source's `Retry-After` is a floor on the delay, but it is never allowed to exceed the exhausted cooldown. Until `next_attempt_at`, the partition is not requested at all, and its tick report shows `backing_off`.

**Exhausted.** After `INGEST_MAX_ATTEMPTS` (default 5) consecutive failures, the partition is `exhausted`. It gets one probe per `INGEST_EXHAUSTED_COOLDOWN_SEC` (default 24 h). A successful page resets `attempts` and the schedule.

**Mid-cycle failure.** The saved cursor and the rows already written are kept. After the backoff, the partition resumes at the failed page.

**Order within a tick.** Partitions with a cycle in progress go first, then never-ingested ones, then the least recently advanced. A completed partition therefore cannot take the whole budget on every tick and starve a partition that is half read.

**Durable resume.** Rows are written before the checkpoint advances. If the checkpoint write fails, as in a crash, the next tick re-reads the same page. `INSERT OR IGNORE` makes that re-read add nothing.

**Queue state.** `ingestStatus()` reports these fields for each partition:
- `attempts`;
- `next_attempt_at`;
- `observed_empty_at`;
- `updated_at`.

`ingestQueueSummary()` gives:
- counts by state;
- the number of partitions due, backing off and mid-cycle;
- the oldest complete as-of;
- the next attempt time.

**Admin health (#148).** Ingestion's queue is its partitions, not `work_items`, so the admin health handler passes `ingestLagQueue` to `allJobLag` for the `ingest` job. Without it the row read depth 0 and `idle` even with every partition exhausted. Its fields are:
- `depth`: the partitions without a complete cycle (not `fresh` or `verified_empty`, or mid-cycle).
- `in_progress`: the mid-cycle partitions.
- `parked`: the exhausted partitions.
- `oldest_due_age_ms`: counted from the outstanding partition's `last_complete_as_of`, or from `failing_since` if it never completed.
- `queue_detail`: the `ingestQueueSummary()` output.

A partition that keeps failing while the job succeeds therefore shows as `lagging`, with the backlog warning. `failing_since` is set on the first failure after a complete cycle and is cleared when a cycle completes.

**Local drain.** `drainIngest(env, { sources, now, maxTicks })` runs ticks at a fixed clock until one of three things happens:
- nothing is due;
- a tick finishes without hitting the budget;
- `maxTicks` is reached.

It goes through the same off switch and production guard as the scheduled tick. Two drains over fresh databases end in identical state. The scheduled trigger never calls it.

Tests: `test/ingest-retry.mjs`.

## Sinks

The scheduler owns the trigger, budget, checkpoints, retry and order. A **sink** owns only the write. Each source names its sink in `INGEST_SOURCES` (`"sink": "<id>"`); the default is `staging`, the `ingest_staging` table.

Contract: `async write(env, { source, partition, observations, runId, now, page }) → { written }`.
- `page` is `{ cursor, next_cursor, as_of }`, the identity of the page being written. A re-read of the same page after a crash or a sink failure carries the same `cursor` and `as_of`, so a sink can key an idempotent attempt to it. The #197 contract's `applyBatch` uses it as its `attempt_id`.
- It must be idempotent: a replayed page writes 0.
- It throws only on a storage failure. The partition is then reported `sink_failed`, with no backoff because the source is not at fault, and the checkpoint stays put so the page is read again.

An unknown sink id refuses the source; it is never defaulted to `staging`. Refused sources are listed in the tick result as `refused: [{ source, reason: "unknown_sink:<id>" }]`. A tick where every source was refused is `skipped: "all_refused"`, not `"no_sources"`, so the misconfiguration stays visible.

A sink may also return `dead_letters: <count>`. A page with dead letters makes its cycle `partial` with the reason `dead_letters`, so the last complete as-of does not move.

### The contract sink

`"sink": "contract"` (`worker/lib/ingest-contract-sink.js`) writes each page through `applyBatch()` (#197) into `observations`. The adapter must supply a #194 envelope per observation (`envelope`), or name an unreadable record (`malformed`). A row with neither is a `missing_envelope` dead letter, and one whose envelope names another source is `source_mismatch`. A page of chain rows also retires rows of the blocks it replaces, which costs one more read of the table per chain. A page costs one D1 read per observation plus one, and one atomic batch. No source uses it yet; the fixture adapter supplies no envelopes.

### The market sink

This is the hook #162 (#354, Session 04) needs. Its #160 writer (natural-key dedupe, restatements by `supersedes`, no zeros) registers as a sink, and #144's single scheduler drives it. No change to `worker/index.js` or `wrangler.jsonc` is needed for that.

### Market sources (#162 on #144)

`worker/lib/ingest-market-sink.js` carries the split agreed on #354:

- `marketAdapter(src, { subjects, allowRecorded, transport?, timeoutMs })` wraps a #162 source adapter (`request` / `parse`, e.g. `json-feed`) as a #144 adapter. The partition is a #162 dataset (`price`, `supply:circulating`, …). The cursor is the `subject_id` of the last subject in the previous batch, with subjects walked in `subject_id` order. A typed #162 failure (`timeout`, `http-error`, `malformed`, `rate-limited`, `empty-success`) becomes `status: "unavailable"` with that `reason`. A 429 passes its `Retry-After` as `retryAfterSec`. A malformed or missing record makes the page `partial` (`malformed_records` / `missing_subjects`), and the rest is written. A source that `sourceGate` refuses (unlicensed, recorded outside tests, operator-disabled) sends no request and reports `source_disabled:<reason>`.
- `marketSink({ sources, evidence? })` is the `market` sink. It stores each page's raw body once, under `market/<source>/<sha256>.json`, before any row cites it. It then calls #354's `writeRecord` for each observation. A replayed page writes 0 rows and creates no new evidence object; a create-only store (#377) reports an existing key as success. A storage failure throws.
- `marketRegistrations(srcs, opts)` returns `{ adapters, sinks, sources }` for `runScheduledIngest(env, ctx, opts)`.

Nothing is registered by default and no cron is added. #354's own `market-ingest` loop is not wired into `scheduled()` and retires in favour of this path. No live feed runs until #195. `test/ingest-market-sink.mjs` runs #354's recorded 25-subject fixture through both paths and requires identical `price_observations` and `supply_observations` rows. It also checks replay, storage failure, 429, empty-success, timeout, gating, malformed records, budget resume and refused sinks.
