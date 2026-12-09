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

## No numeric target without a baseline

`scanTargets` flags a numeric service target that has no link of the form `[baseline: bl_<id>]`, scanning published pages and `docs/`. Flagged forms:
- uptime or availability percentages;
- SLO or SLA figures;
- "updated within N minutes" and similar latency promises.

Known pre-existing findings are reported on #247 rather than edited here: `docs/pricing-strategy.md` lines 107, 278 and 280 (99.5% / 99.9% uptime targets). Any new unlinked target fails the test.
