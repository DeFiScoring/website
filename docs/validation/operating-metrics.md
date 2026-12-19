# Operating metrics: definitions (#247)

Status: draft definitions with offline computation. **No target number is stated here or anywhere until a baseline exists.**

- Implementation: `validation/lib/ops-metrics.js`.
- Tests: `test/validation-ops-metrics.mjs`, on synthetic recorded-shape fixtures.
- Not yet built: instrumentation in the worker, storage of the series, and `GET /api/admin/metrics`. These are coordinated changes to shared files, proposed on #247 before any edit.

## Stored request measurement (closed shape, no personal data)

`request_id, endpoint, class, dataset, served_at, observed_at, ingested_at, http_status, data_state`

- `data_state` is one of `fresh`, `stale`, `partial`, `failed`.
- Any other field, such as a wallet, address, user, IP or account field, is rejected.

## 1. Realized data latency

- **Definitions:** per published value, `serve_latency = served_at − observed_at` and `ingest_latency = ingested_at − observed_at`, in seconds.
- **Reporting:** per class and per dataset, as a distribution (n, median, p90, p99, max) using deterministic nearest-rank percentiles. No mean is reported on its own.
- **Gaps:** a record with no observation time is a **measurement gap**. It is excluded from the distribution and counted, never treated as zero.

## 2. Availability, separate from complete-and-fresh

Per public read endpoint, over requests with a recorded status:
- `availability = 2xx / measured`;
- `complete_fresh_share = (2xx with data_state fresh) / measured`.

A 200 served with stale, partial or failed data is **available but degraded**, and it is counted under its state. A 2xx with no stated data state is never counted as fresh. Requests with no recorded status are gaps.

## 3. Cost per 1,000 scored assets

`cost per 1,000 = Σ component cost / scored subjects × 1,000`. Components are listed separately: requests, compute, queue operations, database rows read and written, stored rows, KV and object storage, and external data.

- **Arithmetic:** exact decimals, half-up, stated precision of 6 decimal places.
- **Unit prices:** an input that names its `source` (the account's billing export, or the platform's current published pricing) and its `captured_at`. Nothing is hard-coded or taken from memory.
- **Missing price:** a used component without a price makes the result `incomplete`, with no total. It is never priced at zero.

## 4. Analyst task time

- **Protocol first:** the protocol (tasks, participant profile without personal data, planned sample size, success criteria) is written **before** the first session. Otherwise the result is refused.
- **Per-task results:** n, successes, success share, and the median and p90 of successful times. Every result shows n.
- **Below the planned sample:** a task reads `baseline_in_progress`.

## Measurement states

`not_yet_measured`, `baseline_in_progress`, `baseline_complete`, `target_proposed`, `target_approved`, `breached`, `measurement_gap`.

A gap is reported as a gap. It is excluded from aggregates and is never counted as zero or as success.

## Adapter: served response → request record

`validation/lib/ops-adapter.js` turns one served response into the closed request record above. It reads only what the response states.

- **`GET /api/protocols`** (class `protocol`, dataset `catalog_tvl`):
  - `served_at` is the body `timestamp`;
  - `observed_at` and `ingested_at` are the body `fetched_at`;
  - `data_state` is:
    - `failed` for a non-2xx response or `success: false`;
    - `partial` when any catalog entry has no upstream data;
    - `stale` or `fresh` from the age at serving against a freshness budget, passed as an argument and pending #254;
    - `null`, a measurement gap, when no observation time is stated. A legacy cache without `fetched_at` is one example. It is never treated as fresh.
- **Other endpoints** are reported `unmapped` until they state their observation time.
- **Contents:** no address, wallet, user or IP field is copied.

**Reproducible local samples:** `validation/fixtures/ops-metrics/protocols-samples.mjs` drives the **real** handler offline, with a stubbed upstream, an in-memory KV (TTL honoured) and a fixed clock. It produces:
- six scenarios: cold, warm, aged, partial upstream failure, legacy cache, and 404;
- a seeded 48 h series: one request every 15 min, with 2% of upstream lookups failing.

The suite fails if any real network call is made.

**Missing TVL is unknown (#580).** Until #580, `worker/lib/protocols.js` stored an upstream answer without `tvl` as `tvlUsd: 0`, and the adapter could not tell that from a real zero. That limitation was recorded under an owner decision of 2026-12-13 for #247. #580's acceptance list then asked for the fix, and the designated owner confirmed on 2026-12-19 that the #580 behaviour supersedes the 2026-12-13 record. Now:
- a missing, non-numeric, negative or non-finite `tvl` is stored as `tvlUsd: null`, with `missing: ["tvl"]`;
- an observed `0` stays `0`, with `missing: []`;
- the adapter reports a catalog that holds any such item as `partial`, never `fresh`;
- `/api/recommendations` passes the `null` through and leaves the TVL figure out of its rationale.

`test/validation-ops-adapter.mjs` asserts each of these.

## Calibration worksheet (#254)

`validation/lib/calibration-worksheet.js` shows what a baseline would show for each class and dataset, before any objective is chosen:
- sample size, answered count, measurement gaps and data states;
- the served-age distribution;
- attainment at each **candidate** budget. The candidates are a sweep, not a choice, and gaps and failures count against attainment.

Every row says where its data came from: `fixture`, `local_sample` or `production`.

Below `min_samples`, which is an argument, a row is `baseline_in_progress` and shows no rate. The objective column is always `null`, with status `pending_owner_decision`. The worksheet never picks a number.

Local sample result (the 48 h series above, `local_sample`, not production):

| Class / dataset | n | Gaps | fresh / partial | Served age median / p90 / max | ≤ 600 s | ≤ 1800 s | ≤ 3600 s |
|---|---|---|---|---|---|---|---|
| protocol / catalog_tvl | 192 | 0 | 136 / 56 | 900 / 2700 / 2700 s | 0.2500 | 0.7500 | 1.0000 |

This measures how the handler's own 1 h cache behaves at a 15-minute request cadence. It says nothing about production traffic, upstream latency or other endpoints, so it is not a baseline for an objective.

## No numeric target without a baseline

`scanTargets` flags a numeric service target that has no link of the form `[baseline: bl_<id>]`, scanning published pages and `docs/`. Flagged forms:
- uptime or availability percentages;
- SLO or SLA figures;
- "updated within N minutes" and similar latency promises.

Known pre-existing findings are reported on #247 rather than edited here: `docs/pricing-strategy.md` lines 107, 278 and 280 (99.5% / 99.9% uptime targets). Any new unlinked target fails the test.
