# Load test and capacity/cost baseline (#203)

Status: **driver and dry run only.** The methodology follows #371 (Session 12): operation counts rather than laptop timings, limits keyed by their #193 id, and per-unit prices with a read date. No full run has been made, because no isolated environment exists yet (#80). The first full run will be the baseline, and its results set the pass criteria.

## Command

```bash
node scripts/loadtest/run.mjs --dry-run
```

The dry run executes every workload once, at minimal volume. It runs sequentially against the in-process Worker, using shimmed D1 and KV. `npm test` runs it as the `loadtest` suite, so the driver keeps working.

```bash
node scripts/loadtest/run.mjs --target https://<isolated-host> --bindings bindings.json --dataset <dir> --limits docs/architecture/data-plane.json --out docs/architecture/load-results/<date>.json
```

A full run is manual. Make one before each coverage expansion, never on a pull request. `bindings.json` declares the isolated environment's binding ids, for example `{"HEALTH_DB": "<isolated d1 id>", "DEFI_CACHE": "<isolated kv id>"}`.

Exit codes:

| Code | Meaning |
|---|---|
| 0 | completed |
| 1 | usage error |
| 2 | invalid: isolation refused |
| 3 | aborted: safety stop |

## Safety

`scripts/loadtest/guard.mjs` decides isolation before any request is made. It reads the production identity from `wrangler.jsonc`, so new routes and bindings are covered without editing the guard. A run becomes **invalid** when any of these is true:

- the target host is a route host (`defiscoring.com`, `www.defiscoring.com` or a subdomain);
- the target host is the Worker's own `defiscoring.<account>.workers.dev`;
- a declared binding id equals a production KV or D1 id;
- the target reports `ENVIRONMENT=production`;
- a remote target declares no bindings, because isolation that cannot be shown is treated as absent.

During a run, every outbound request from an in-process target goes to the replay upstream in `scripts/loadtest/upstream.mjs`. The replay never forwards a request. It answers with an explicit `replay_no_data` error, or with a seeded, simulated timeout during the failure workload.

Two separate logs record the outbound requests:

- the observer on `globalThis.fetch` records every request the target attempted;
- the replay records every request it answered.

The run is clean only when the two logs are equal. A difference stops the run as **aborted** (`third_party_request`). The run is also aborted when a workload other than `failure` exceeds the error-rate threshold in `workloads.json`.

## Workloads (`scripts/loadtest/workloads.json`)

| id | kind | full run | dry run |
|---|---|---|---|
| public-read | http | 5 → 20 → 50 rps, 60 s steps | 1 request per route |
| ingestion | scheduled (`ingest`, `rescore`) | cohorts 25, 100, 250 | cohort 1, one tick |
| backfill | scheduled (`ingest`, #145) | 30-day window | one tick |
| failure | http, cache-cold, 30 % upstream timeouts | 20 rps, 60 s | 2 requests per route |
| cold-start | http, after KV is emptied | 20 rps, 30 s | 1 request per route |

Scheduled jobs resolve to cron expressions through `jobs`. A job whose cron is not in this build's `wrangler.jsonc` is reported as `not_available`, never simulated. On `main` the `*/30 * * * *` cron dispatches `ingest` (#144), so the offline dry run (`node scripts/loadtest/run.mjs --dry-run`) reports `ingest` (`*/30`) and `rescore` (`*/15`) as available for the ingestion workload and `ingest` as available for the backfill workload; both complete. With `INGEST_ENABLED` unset the dry-run `ingest` ticks record outcome `skipped`.

## Results file

The schema is `defiscoring.loadtest.results/2` (`/2` since #577 split the D1 limit row). Each file records:

- `run_id`, `state` (`planned`, `running`, `completed`, `aborted`, `invalid`) and `mode`;
- `commit`, `config_hash` and `dataset_hash`;
- `target`, with its host only;
- the isolation verdict;
- for each workload: requests, errors, status counts, latency p50/p95/p99/max (full runs only), subrequests per invocation, and `d1_statements` (`total`, `per_invocation_max`, `per_invocation_mean`). Paced HTTP steps run concurrently and share one counter, so they report a step mean and no per-invocation maximum;
- `network`: the two log counts, whether they are equal, and the third-party count;
- `usage`;
- `limits`: one row per #193 limit, marked `modelled_offline`, `not_exercised`, `measured` (with headroom) or `limit_reached`, plus the run id that established it;
- `cost`.

Locators never contain a query string or userinfo.

Quantities the local runtime cannot measure are `null`, never estimated: CPU time, R2 operations, queue depth and log volume. A full run reads them from Cloudflare analytics for the isolated account.

### D1: five separate quantities (#577)

| Quantity | Field | Source | Feeds |
|---|---|---|---|
| Statements over the run | `usage.d1_statements` | the meter, once per statement requested (`scripts/loadtest/metering.mjs`) | a count only; no limit row |
| Statements in one invocation | `usage.d1_statements_per_invocation_max`, and per workload `d1_statements` | the meter, read before and after each sequential invocation | limit row `d1_queries_per_invocation` (cell `d1.queries`) |
| Rows read | `usage.d1_rows_read` | `result.meta.rows_read` of every executed statement | limit row `d1_rows_read`; cost |
| Rows written | `usage.d1_rows_written` | `result.meta.rows_written` of every executed statement | limit row `d1_rows_written`; cost |
| Cost | `cost` | rows only, never statements | — |

Rows are summed only when every executed statement reported both numbers. If any statement did not (`first()`, `raw()` and `exec()` return no metadata, a failed statement returns none, and the node shim returns `{ changes, last_row_id }` only), or no statement ran, both row totals are `null` and `usage.d1_rows_unknown_reason` says why, for example `rows_unreported_by_binding:9_of_9_statements`. A partial sum or a zero is never reported. workerd's local D1 does return `rows_read` and `rows_written` per statement, batches included (checked 2026-12-14 with Miniflare), so a run against workerd or Cloudflare can fill them. The node-shim dry run cannot, and stays `unpriced`.

## Limits

Each row in `LIMITS` names its `data_plane_id`, the limit's id in `docs/architecture/data-plane.json` (#193, #341). The same ids are used by #371. A limit's value is used only when that cell is `confirmed`. Each row gets one of these statuses:
- `modelled_offline`: a dry run counted the operation in the local runtime (subrequests per invocation, D1 statements per invocation, KV writes). This is not a measurement on Cloudflare.
- `not_exercised`: the run says nothing about it (CPU ms, D1 rows when the binding does not report them, D1 size, R2, queues, log volume).
- `measured` / `limit_reached`: only a full run against an isolated environment can produce these.

## Cost

`docs/architecture/load-prices.json` names the plan (**Workers Paid**, decided by the owner on 2026-12-11) and gives, for every unit (`worker_requests`, `subrequests`, `d1_rows_written`, `d1_rows_read`, `kv_reads`, `kv_writes`), the official pricing URL, the overage `usd_per_million`, the `included_per_month` allowance and the `read_on` date (2026-12-11). `computeCost` uses a price only when it is filled and dated. While any used quantity is unmeasured, it reports `status: "unpriced"` with the reasons and keeps every figure `null`. A dry run is always in this state, because D1 rows cannot be counted locally. Once every used unit is measured, it reports:
- `run_usd` at the overage rate (`run_basis: "overage_rate"`): the marginal cost of the run's traffic once the allowances are used up;
- the cost per 1,000 scored assets and per 1,000 public reads, on the same basis;
- `monthly_usage_above_included_usd`: each unit scaled to the monthly volume, minus its allowance, at the overage rate;
- `monthly_projection_usd`: that amount plus the plan's base fee, compared with the approved ceiling in the price file's `ceiling` block, which `scripts/loadtest/run.mjs` passes to the driver.

The project owner set the base fee ($5/month) and the approved monthly ceiling ($50) on 2026-12-13. A projection still needs the expected monthly public reads (`monthly.public_reads`). Until that is given, `projection_reasons` includes `monthly_volume_not_set`, and the comparison is `not_computed`. A dry run stays `unpriced`, because D1 rows are not countable offline. R2 is not metered by the driver, so its prices are recorded on #193 and not here. A price file without `plan` keeps the earlier linear projection.

Latency is recorded only in a full run. A dry run reports `latency_ms` as `null` (`not_recorded_offline`).

## Not yet covered (acceptance in #203)

- **Isolated environment (#80).** A full run is blocked until it exists. A remote target's own replay endpoint must also expose its request log; until it does, `network.verifiable` is `false` for remote runs.
- **Cohort seeding.** It needs the public asset tables (#110, #111). Until then, cohorts report `seeded: false` and the cost per scored asset is not computed.
- **Last complete cohort under failure (#198).** The dry run checks that failure never raises the success rate above the fault-free cold run. The as-of read path itself is not on `main`.
- **Limit metrics.** Limits are marked from `docs/architecture/data-plane.json` (#341) when it is present. Rows without a `metric` stay `not_exercised`.
- **Pricing:** Workers Paid unit prices (2026-12-11), base fee $5/month, and ceiling $50/month (2026-12-13) are set. Still needed: the expected monthly public reads, and a full run on Cloudflare (#80) so D1 rows are measured.
