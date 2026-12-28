# Decision: data-plane components by phase, service limits, cost ceiling and retention

Decision: #193 (parent #114). Status: **proposed**. Tables: `docs/architecture/data-plane.json`. Test: `test/data-plane.mjs`.

This record fixes which Cloudflare component carries which responsibility in each phase, so that no cluster picks storage ad hoc. The JSON file is authoritative, and the tables below are rendered from it. The facts test fails if `wrangler.jsonc` gains a binding type that this record does not list for the current phase (M0).

**Frontend and API boundary.** The plane uses the Pages frontend and the Workers API planned in #79, #80, #81. It adds no second publisher and no second router. The Worker stays the only API.

## Phases

- **M0**: Today: one Worker serves the site assets and the API; D1, KV and cron do everything.
- **M1**: Evidence plane: the first queue and the R2 evidence store; ingestion split from re-scoring (#144, #196, #197).
- **M2**: Scale: cohorts of 100+ assets, backfill (#145), point-in-time archive (#118), Pages frontend (#79-#81).
- **M3**: Later attachments: owner-operated nodes through #115, plus anything that needs a plan change.

## Components by phase

| Component | Responsibility | Data classes | Bindings | M0 | M1 | M2 | M3 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `pages` | Static frontend. Today the same Worker serves the Jekyll build as static assets (the `assets` binding). #79-#81 move it to Pages. The data plane adds no second publisher or router. | static site build | `assets` | Worker static assets (`assets.directory` ./_site, `run_worker_first`). | Unchanged; the data plane publishes nothing here. | Cloudflare Pages per #79/#80/#81, with the Worker keeping /api/*. | Unchanged. |
| `workers_api` | The only public API and router. It reads indexed snapshots from D1, hot reads from KV, and raw evidence from R2 only for audit endpoints. | hot reads (via KV); indexed snapshots (via D1) | `main` `routes` `ai` `observability` `version_metadata` | worker/index.js serves every route; Workers AI (`ai`) backs the risk profile and audit text. | Unchanged router; reads gain freshness and as-of metadata (#146, #198). | Unchanged router behind the Pages frontend (#80). | Unchanged. |
| `scheduled_triggers` | Clocks only. Each cron tick enqueues or claims bounded work; it does not own crawl loops. Each run is recorded in job_runs (#142). | job logs (via D1) | `triggers` | Four crons (`triggers.crons`): daily 03:17 retention prune and sanctions refresh, 5-minute alert scan, 15-minute re-score, 30-minute asset ingestion (#144, off unless INGEST_ENABLED=1); each run is bounded by a subrequest budget. | Ingestion keeps its own trigger (#144; already the `*/30` cron in M0); ticks enqueue to the first queue instead of fetching inline. | Backfill is started by an operator and paced by the queue, not by a cron loop (#145). | Unchanged. |
| `queues` | Fetching, retry and backfill fan-out with at-least-once delivery. Consumers must be idempotent (#197). | work messages (transient) | `queues` | Absent. The D1 work_items table (#142/#143) carries fair claims, backoff and parking. | One ingestion queue, if the plan provides it. Interim path: keep the D1 work_items queue. | A backfill queue separate from live ingestion, so backfill cannot starve freshness. | Unchanged. |
| `d1` | System of record for registry and configuration, indexed snapshots, job state and the evidence manifest (pointers to R2 objects). | registry and configuration; indexed snapshots; job logs; evidence manifest | `d1_databases` | One database (HEALTH_DB) holds everything, with one retention variable. | Adds the evidence manifest and observation tables. Raw bodies never go in D1. | Retention per data class (see retention); still one database unless the size limit is approached. | Unchanged. |
| `r2` | Immutable raw evidence, model artifacts and large frozen replay datasets, written create-only and addressed by content hash. | raw evidence; model artifacts; replay datasets | `r2_buckets` | Absent. | One bucket with prefixes raw/, artifacts/ and replay/ (#196), if the plan provides it. Interim path: keep the raw body hash and locator in D1, and do not store bodies. | Unchanged; lifecycle rules per prefix (see retention). | Unchanged. |
| `kv` | Cache only: hot reads that can be rebuilt from D1 or R2. Nothing irreplaceable lives in KV. | hot reads | `kv_namespaces` | DEFI_CACHE and PROFILE_CACHE. Two irreplaceable uses exist and violate this rule: the protocol score payload and the approval-scan cursor. | The approval-scan cursor moves to job_checkpoints (#142/#145); the protocol score payload gets a D1 row. | Cache-only. | Unchanged. |

### Components new in M1

- `queues`: availability on the current plan is **available** (limit `queues.plan`, confirmed 2026-12-14: offered on Workers Paid). Interim M1 path on existing bindings: worker/lib/jobs.js claimDue/completeItem on D1 work_items (#273) driven by the existing */15 cron. No new binding is needed.
- `r2`: availability on the current plan is **owner action needed**: the R2 bucket needs owner approval (`gated-bindings`), and until then no `r2_buckets` binding may appear in wrangler.jsonc. Interim M1 path on existing bindings: No evidence is stored and nothing that needs it is published: until the R2 bucket is approved, publishWithEvidence (#369) returns unavailable for any value whose raw response cannot be stored. Owner decision 2026-12-10 (open_decisions r2-interim-path). Ingestion still runs and records request identity in D1.

M1 never waits on a purchase. Each component above has an interim path that uses only bindings already present.

## Systems of record

| Data class | System of record |
| --- | --- |
| registry and configuration | `d1` |
| indexed snapshots | `d1` |
| raw evidence | `r2` |
| model artifacts | `r2` |
| replay datasets | `r2` |
| hot reads | `kv` |

KV is never the system of record for anything that cannot be rebuilt. Two M0 uses break this rule (the protocol score payload and the approval-scan cursor), and their M1 moves are listed under `kv`.

## Service limits

Every cell must record a value, the plan it applies to, the documentation page and the date it was read. Values are not copied from memory or from code comments; the subrequest figure in a `worker/lib/providers.js` comment, for example, is not a source.

**Read 2026-12-14:** every cell below was read on 2026-12-14 from its linked page for the Workers Paid plan (owner decision of 2026-12-11) and is `confirmed`. Two cells carry numbers that code compares against: `workers.subrequests` (10000) and `d1.queries` (1000); the rest are descriptive text. Confirming the cells is not acceptance: the record stays *proposed* until the owner accepts it, and the monthly ceiling below stays an owner decision. Cron changes take up to 15 minutes to propagate, so a schedule change can miss runs; the scheduler heartbeat (#148) must tolerate that window.

| Id | Component | Limit | Value | Plan | Source | Read on | Status |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `workers.subrequests` | `workers_api` | Subrequests per invocation | 10,000 per invocation by default, configurable up to 10 million in the Wrangler `limits` block; KV, D1 and R2 calls count as subrequests (Free: 50) | Workers Paid | [docs](https://developers.cloudflare.com/workers/platform/limits/) | 2026-12-14 | confirmed |
| `workers.cpu.http` | `workers_api` | CPU time per HTTP request | 5 min maximum (default 30 s) | Workers Paid | [docs](https://developers.cloudflare.com/workers/platform/limits/) | 2026-12-14 | confirmed |
| `workers.cpu.cron` | `scheduled_triggers` | CPU time per Cron Trigger invocation | 5 min maximum (default 30 s) for schedules under 1 hour; 15 min for intervals of 1 hour or more; 15 min wall time | Workers Paid | [docs](https://developers.cloudflare.com/workers/platform/limits/) | 2026-12-14 | confirmed |
| `workers.memory` | `workers_api` | Memory per isolate | 128 MB per isolate | Workers Paid | [docs](https://developers.cloudflare.com/workers/platform/limits/) | 2026-12-14 | confirmed |
| `cron.count` | `scheduled_triggers` | Cron Triggers per Worker / account | 1,000 Cron Triggers per account (Free: 5) | Workers Paid | [docs](https://developers.cloudflare.com/workers/platform/limits/) | 2026-12-14 | confirmed |
| `cron.granularity` | `scheduled_triggers` | Schedule granularity and missed-run behaviour | 1 minute (five-field cron, UTC); a change takes up to 15 minutes to propagate and scheduled invocations can be missed until it has | Workers Paid | [docs](https://developers.cloudflare.com/workers/configuration/cron-triggers/) | 2026-12-14 | confirmed |
| `queues.batch` | `queues` | Max batch size and batch wait | 100 messages per consumer batch; batch wait up to 60 s; sendBatch up to 100 messages or 256 KB | Workers Paid | [docs](https://developers.cloudflare.com/queues/platform/limits/) | 2026-12-14 | confirmed |
| `queues.message` | `queues` | Message size, retention and max delay | 128 KB per message; retention 4 days by default, configurable to 14 days; delaySeconds up to 24 hours | Workers Paid | [docs](https://developers.cloudflare.com/queues/platform/limits/) | 2026-12-14 | confirmed |
| `queues.retries` | `queues` | Max retries and dead-letter behaviour | 100 retries per message | Workers Paid | [docs](https://developers.cloudflare.com/queues/platform/limits/) | 2026-12-14 | confirmed |
| `queues.consumer` | `queues` | Consumer concurrency and wall time | 250 concurrent push-based consumer invocations; 15 min wall clock per invocation; consumer CPU configurable to 5 min | Workers Paid | [docs](https://developers.cloudflare.com/queues/platform/limits/) | 2026-12-14 | confirmed |
| `queues.delivery` | `queues` | Delivery semantics | at least once by default (a message may occasionally be delivered more than once) | Workers Paid | [docs](https://developers.cloudflare.com/queues/reference/delivery-guarantees/) | 2026-12-14 | confirmed |
| `queues.plan` | `queues` | Availability on the account's plan | offered on Workers Free (10,000 operations/day, 24 h retention) and Workers Paid (1,000,000 operations/month included, then $0.40 per million) | Workers Paid | [docs](https://developers.cloudflare.com/queues/platform/pricing/) | 2026-12-14 | confirmed |
| `d1.size` | `d1` | Max database size and storage per account | 10 GB per database; 1 TB per account | Workers Paid | [docs](https://developers.cloudflare.com/d1/platform/limits/) | 2026-12-14 | confirmed |
| `d1.row` | `d1` | Max row / string / BLOB size | 2,000,000 bytes per string, BLOB or row | Workers Paid | [docs](https://developers.cloudflare.com/d1/platform/limits/) | 2026-12-14 | confirmed |
| `d1.statement` | `d1` | Max SQL statement length and bound parameters | 100,000 bytes per SQL statement; 100 bound parameters per query; 5 terms per compound SELECT | Workers Paid | [docs](https://developers.cloudflare.com/d1/platform/limits/) | 2026-12-14 | confirmed |
| `d1.queries` | `d1` | Queries per Worker invocation and per-query time | 1,000 queries per Worker invocation (Free: 50); 30 s maximum per query | Workers Paid | [docs](https://developers.cloudflare.com/d1/platform/limits/) | 2026-12-14 | confirmed |
| `r2.object` | `r2` | Max object and single-upload size | 5 TiB per object; 5 GiB single-part upload; 4.995 TiB multipart | Workers Paid | [docs](https://developers.cloudflare.com/r2/platform/limits/) | 2026-12-14 | confirmed |
| `r2.key_rate` | `r2` | Writes per second to the same key | 1 concurrent write per second to the same object key | Workers Paid | [docs](https://developers.cloudflare.com/r2/platform/limits/) | 2026-12-14 | confirmed |
| `r2.classes` | `r2` | Class A / Class B operations and free allowance | Standard storage: Class A $4.50 per million, Class B $0.36 per million; 1 million Class A and 10 million Class B included per month | Workers Paid | [docs](https://developers.cloudflare.com/r2/pricing/) | 2026-12-14 | confirmed |
| `kv.value` | `kv` | Max value, key and metadata size | 25 MiB value; 512-byte key; 1,024-byte metadata | Workers Paid | [docs](https://developers.cloudflare.com/kv/platform/limits/) | 2026-12-14 | confirmed |
| `kv.write_rate` | `kv` | Writes per second to the same key; operations per invocation | 1 write per second to the same key; 1,000 operations per Worker invocation | Workers Paid | [docs](https://developers.cloudflare.com/kv/platform/limits/) | 2026-12-14 | confirmed |
| `kv.consistency` | `kv` | Consistency model and propagation | eventually consistent: usually visible at once where written, up to 60 s or more elsewhere | Workers Paid | [docs](https://developers.cloudflare.com/kv/concepts/how-kv-works/) | 2026-12-14 | confirmed |

## Cost ceiling

Inputs: assets, sources, observations per day, evidence bytes per observation, reads per day. The monthly ceiling is **$50 per month**, approved by project owner (#193) on 2026-12-13 and recorded in docs/architecture/load-prices.json (`ceiling.approved_monthly_usd`); the facts test fails if the two disagree. The comparison of the measured projection with the ceiling stays **not_computed** until the #203 baseline runs live in the isolated environment. When a budget alarm fires: Reduce crawl frequency (lengthen freshness budgets per #146) before dropping or shortening evidence retention.

## Retention

| Data class | Store | Rule |
| --- | --- | --- |
| raw evidence | `r2` | Immutable; create-only writes. Kept while any published snapshot or the point-in-time archive (#118) cites it. A licence that forbids retention (#195) overrides this, and then only the hash and locator are kept. |
| normalized observations | `d1` | Kept for the point-in-time window #118 sets. Restatements append; nothing is overwritten. |
| published snapshots | `d1` | Immutable once published; kept indefinitely for point-in-time validation (#118). |
| model artifacts | `r2` | Immutable; every published model version kept indefinitely. |
| replay datasets | `r2` | Frozen sets immutable; superseded sets kept until no test or archive references their hash. Small synthetic sets live in test/datasets/ (#199). |
| job logs | `d1` | job_runs pruned after JOB_RUN_RETENTION_DAYS (30), keeping the latest ok run per job (#142). |
| caches | `kv` | TTL-bound; always rebuildable; never the only copy. |

## Load test plan

Executed in #203 against an isolated environment, never production. Workloads:
1. **Cold-start cohort.** 25 and 100 subjects from the `clean-cohort-*` datasets (#199), replayed through the ingestion path.
2. **Outage.** The `provider-timeout` and `partial` datasets at full cohort size.
3. **Backfill.** A backfill running beside live ingestion (#145).

Pass criteria:
- No invocation exceeds the confirmed `workers.subrequests` and `workers.cpu.cron` limits.
- Queue lag stays inside the freshness budgets of #146.
- D1 growth per day, extrapolated, stays under the confirmed `d1.size`.
- The measured cost inputs feed the ceiling above.

## Node independence

- **M0**: Etherscan v2, Moralis, the operator's nodes (RPC_URL_<chainId>) or a public RPC (ETH_RPC_URL), CoinGecko, DefiLlama, Reservoir, Snapshot — all third-party HTTP (docs/coverage-inventory.json).
- **M1**: Same sources; the operator override RPC_URL_<chainId> may point at any provider endpoint.
- **M2**: Same sources plus licensed sources the register (#195) admits.
- **Later attachment:** #115: owner-operated or cloud full nodes attach later through the RPC_URL_<chainId> override and the node bindings owned by session 08. No M0-M2 row depends on them.
- **Which source may feed which rating:** [rating-source-modes](../decisions/rating-source-modes.md). Proposed; nothing in it is approved.

## Rejected alternatives

- **Durable Objects as the job coordinator**: Ordering and leases are already met by D1 compare-and-set (job_checkpoints, work_items); a DO adds a second state store to back up and test.
- **Analytics Engine for observations**: Sampled and aggregate-oriented; observations need exact, replayable rows with lineage.
- **A second D1 database now**: Splits joins and migrations before any size limit is shown to bind; revisit when d1.size is confirmed and measured in #203.
- **KV as evidence store**: Eventually consistent and expiring by design; evidence must be immutable and complete.
- **A dedicated node in M1**: Hardware or cloud compute is a purchase and an operation; #115 keeps it a later attachment.

## Open decisions

These are not settled by this record. Each names its owner and the issues it blocks; the facts test fails if one loses its owner or options.

### `r2-interim-path` (decided 2026-12-10, owner: repository owner; blocks #193, #196)

Until the R2 evidence bucket is approved, may a source publish observations with raw_ref null (body hash and safeLocator() recorded in the D1 manifest), or must it publish as unavailable?

**Decision:** Publish as unavailable: no stored evidence, no published value (#369 publishWithEvidence). The raw_ref-null interim path is withdrawn.

1. Publish with raw_ref null, a warning and the D1 hash/locator (the M1 interim path in this record)
2. Refuse to publish: no stored evidence means unavailable (publishWithEvidence in #369)

Runtime adapters (#377) use the binding name EVIDENCE_BUCKET and migration slot 0032; evidenceStoreFromEnv returns null without the binding, so every value routed through publishWithEvidence reads unavailable until R2 is approved.

### `limits-confirmation` (decided 2026-12-14, owner: repository owner; blocks #193, #203)

Confirm each service limit against the current Cloudflare documentation for the account's plan.

**Decision:** Confirmed per limit with a dated source: every cell in the limits table is confirmed (read 2026-12-14, Workers Paid).

1. Confirm per limit with a dated source
2. Leave unconfirmed and keep the load test in modelled_offline mode

Every limit cell was read on 2026-12-14 from its linked Cloudflare page for the Workers Paid plan; readLimits in #356 still ignores any cell that is not confirmed.
The cells were read by S06 from the linked official pages (commit 40fb2666), not measured; the owner accepts them together with this record, whose status stays proposed.

### `cost-ceiling` (decided 2026-12-13, owner: repository owner; blocks #203, #80)

Set the monthly cost ceiling once the baseline load test has run in an isolated environment.

**Decision:** Monthly ceiling $50 (docs/architecture/load-prices.json); the #203 comparison stays not_computed until the baseline runs live.

1. Approve a ceiling from the #203 baseline
2. Keep the ceiling unset and block paid-platform features

### `retention-durations` (open, owner: repository owner; blocks #118, #193)

Approve the retention durations per data class, including how long tombstoned evidence rows are kept.

1. Accept the rules in this record
2. Set different durations

### `gated-bindings` (open, owner: repository owner; blocks #80, #202)

Approve the R2 bucket and the isolated non-production environment before any of their bindings appear in wrangler.jsonc.

1. Approve; the release footprint check (scripts/footprint.mjs, #353) then allows them
2. Defer; the footprint check keeps failing any gated binding

### `source-licensing` (open, owner: repository owner; blocks #195)

Licence terms per source that decide whether raw bodies may be stored or only hashed.

1. Owner decision per source
