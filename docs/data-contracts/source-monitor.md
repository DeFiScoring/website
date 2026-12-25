# Read-only feed monitor: probes and status (#201)

Contract version: **2** · Modules: `worker/lib/source-monitor.js`, `worker/lib/source-probe-results-d1.js` · Tests: `test/source-monitor.mjs` (persistence: `test/lib/probe-results-checks.mjs`) · Fixtures: #332 replay datasets (`test/datasets/`)

The monitor watches upstream feeds separately from the product paths that use them. It is a pure module with an injected `fetch`. It reads upstreams and returns result rows. It imports only the #194 credential-free locator (`safeLocator` from `worker/lib/evidence.js`) — no observation, cohort, score or alert writer (a static check enforces this) — and it holds no binding.

Persistence and the scheduled tick are in place (see [Persistence](#persistence-source_probe_results) and [Scheduled tick](#scheduled-tick)), but nothing calls them yet. The following are later changes, each coordinated with its owner:

- the admin health section (`/api/admin/health`, session 07);
- the cron entry or separate Worker (#193);
- operator notification wiring;
- the probe list, licence classes and budgets from the source and provider registries (#195, #204).

## Four separate questions

A source being down, a source refusing us, data being old and terms being unknown have different owners, so the monitor never folds one into another:

| Question | Field | Opens an incident? |
|---|---|---|
| Is the upstream answering correctly? | `state` | yes, for `failing`, `misconfigured`, `schema-drift`, `diverging`, `unknown` |
| Is it refusing *us* (our rate budget)? | `state` = `rate-limited` | yes, labelled `rate-limited`, never `failing` |
| Is what it answers fresh, empty or stale? | `data_status` | no. A stale chain tip from a healthy source is the freshness owner's (#146) concern, not an outage. |
| Do we know the terms? | `licence` | no. `unknown` is reported on the row and in `reasons`. |

A retry that recovers is recorded (`attempts`, reason `recovered_after_retry:n`) and is not a failure.

## Probe result

`probeOnce(fetch, probe, { clock, retries = 0, timeoutMs })` takes a probe

`{ source_id, probe_id, request, shape, value_path?, data_time?, error_envelope?, expect_value? }`

and returns:

`{ source_id, probe_id, request, at, ok, attempts, latency_ms, http_status, error, drift, value, data_as_of, retry_after_s, freshness_dataset }`

- `request` is `safeLocator(method, url)` (#194). **No URL and no credential is ever stored.**
- `error` is one of:

| Error | When | Retried? |
|---|---|---|
| `timeout` | the fetch timed out | yes |
| `network` | the fetch failed (reset, DNS) | yes |
| `rate_limited` | HTTP 429, or a recognised error envelope whose message says rate limit | yes |
| `http_error` | any other non-2xx | yes |
| `upstream_error` | HTTP 200 with a recognised error envelope (for example Etherscan's `{"status":"0"}`) | no |
| `malformed_body` | 2xx that is not JSON | no |
| `schema_drift` | the body does not conform to the recorded `shape` | no |
| `wrong_answer` | conforming, but `expect_value` does not hold (for example a chain id of `0x89` when `0x1` was asked) | no |
| `not_read_only` | the probe's request is not a read; refused before any request is sent (`refused` gives the reason) | no |

**Read-only by construction** (`readOnlyProblem`):
- GET and HEAD are allowed, without a body.
- POST is allowed only for a JSON-RPC 2.0 call or batch whose every method is in `READ_ONLY_RPC_METHODS` (`eth_chainId`, `net_version`, `eth_blockNumber`, `eth_getBlockByNumber`, `eth_getBlockByHash`, `eth_getBalance`, `eth_call`, `eth_getLogs`, `eth_getCode`, `eth_getStorageAt`, `eth_getTransactionCount`).
- Anything else gets `not_read_only` with zero attempts. The refusal reasons are `method_not_allowed`, `body_on_read`, `post_not_json_rpc` and `rpc_method_not_read_only`.

- An error envelope is checked **before** the shape, so an upstream saying no is never reported as schema drift.
- `drift` lists `missing` and `wrong_type` field paths against the recorded `shape`. Extra fields are not drift.
- `retry_after_s` records a `Retry-After` header. The probe never waits on the wall clock; honouring it is the scheduler's job.
- `data_time` (`{ path, unit: "hex_seconds" | "seconds" | "iso", dataset }`) reads the data's own timestamp into `data_as_of`. `dataset` names a #146 freshness registry entry (`worker/lib/freshness.js`). The monitor holds no freshness budget of its own.

## Per-source state

Freshness has one owner. `cfg.freshness` is the injected #146 `freshness()`. Without it, or without a `data_time.dataset`, no staleness is judged. The registry has no chain-tip entry yet: the suite uses a stand-in with the same result shape for the tip, and the real `freshness()` (`price_observation`) for DefiLlama's own timestamp. Adding a chain-tip budget is #146's decision.

`aggregate(sources, results, cfg)` takes sources `{ source_id, configured, corroborated_by?, licence_class? }` and returns one row per source:

`{ source_id, state, reasons[], last_success, last_failure, consecutive_failures, latest_latency_ms, latest_attempts, schema_drift, diverging, divergence_bp, divergence, data_status, data_age_ms, licence }`

`divergence` is `null` for a source without `corroborated_by`. Otherwise it records what was compared:
`{ compared_sources: [primary_id, corroborating_id], primary: { source_id, value, observed_at }, corroborating: { source_id, value, observed_at }, observation_skew_ms, evaluated_at }`.
Each side is that source's latest successful value and the time it was observed; a later failed probe does not replace it. A side with no value has `value` and `observed_at` null, and no divergence is claimed. When the two observations are more than one monitor interval apart, `reasons` gains `divergence_observation_skew:<s>s`.

| State | When |
|---|---|
| `ok` | The last probe succeeded, it was within the latency threshold, and the source agrees with its corroborating source. |
| `degraded` | Some recent failures, but fewer than `failAfter` in a row; or a slow success. |
| `rate-limited` | At least `failAfter` consecutive failures, **all** `rate_limited`. |
| `failing` | At least `failAfter` consecutive failures, not all rate limits. |
| `misconfigured` | The last answer conformed but was the wrong answer (`wrong_answer`). |
| `schema-drift` | The last response does not conform to the recorded shape, for example a renamed field. |
| `diverging` | The primary and corroborating values differ by more than `divergenceTolBp`. |
| `not-configured` | The source is not configured, so nothing is probed. |
| `unknown` | The monitor has not run within two intervals (or never ran), or the source has no results. The monitor's own staleness wins: a source is never shown `ok` on old results. |

When several conditions hold, the most severe is reported: `unknown` > `failing` > `misconfigured` > `schema-drift` > `rate-limited` > `diverging` > `degraded` > `ok`. Every condition still appears in `reasons`.

| Data status | When |
|---|---|
| `observed` | The last probe succeeded with a value, and the injected #146 `freshness()` says `fresh` (or no freshness is judged). |
| `observed_zero` | The last probe succeeded and the value is `0` (a verified empty answer, not a failure). |
| `stale` | The last probe succeeded, but #146 `freshness(dataset, data_as_of, now)` is anything other than `fresh`. |
| `none` | The last probe failed, or nothing was probed. |

`licence` is the source's configured `licence_class`, or `unknown` when none is configured. The monitor does not validate the vocabulary; reconciling the licence lists is #195's decision.

**Tolerances and intervals are provisional** (`failAfter` 3, latency 5 s, divergence 200 bp, interval 15 min). They are set from a baseline measurement before being approved.

## Persistence (`source_probe_results`)

`migrations/0062_source_probe_results.sql` creates `PROBE_RESULTS_SCHEMA` from `worker/lib/source-probe-results-d1.js` unchanged (slot claimed on #200). It is additive: one table, apart from every product table. The writer imports only the monitor's error vocabulary, and its SQL names no other table (a static check enforces both). The monitor module itself still holds no SQL and no binding.

- **Columns.** One row per probe result, with the fields of the probe result above. `drift` is stored as JSON. `at` is kept as given, and also as epoch milliseconds (`at_ms`). Every filter, every ordering and the idempotency key `(source_id, probe_id, at_ms)` use `at_ms`, because ISO times with and without fractional seconds do not sort as text.
- **`recordProbeResults(db, results, { now })`** writes each row that passes `resultProblem` and reports the others by index: `{ ok, written, duplicates, refused: [{ index, reason }] }`. A replayed row is ignored. A D1 error is reported (`d1_error`), never thrown. Statements stay under D1's 100-parameter limit.
- **`readProbeResults(db, { since, source_ids?, limit? })`** returns rows in the exact `probeOnce` shape, oldest first, so `aggregate` gives the same per-source rows from D1 as from memory. Past `limit` (at most 10,000), the newest rows are kept.
- **`pruneProbeResults(db, { before })`** deletes older rows. Scheduling retention is #142's.

| Result problem | Refused when |
|---|---|
| `bad_ids` | `source_id` or `probe_id` is missing. |
| `bad_time` | `at` is not an ISO-8601 UTC time. |
| `bad_outcome` | `ok` and `error` disagree, or `error` is not a probe error above. |
| `url_in_request` | `request` is not a locator: it has a scheme, user info or no method. The table also refuses `://` itself. |
| `credential_in_request` | A key-like query parameter or key-like path segment is still in the locator, so `safeLocator` did not build it. |
| `bad_number` | `attempts` is not a whole number of 0 or more, or another numeric field is not finite. |

## Notification: once per incident

`incidentUpdates(prevIncidents, rows, { now })` produces at most one notification per transition:

- `opened` when a source first enters an alerting state (`failing`, `rate-limited`, `misconfigured`, `schema-drift`, `diverging` or `unknown`);
- `resolved` when the source leaves it.

Each notice is `{ source_id, kind, state, owner_issue, recovery_action }`. `owner_issue` is `SOURCE_MONITOR_OWNER` (#201). On `opened`, `recovery_action` is the first step for that state, from `SOURCE_RECOVERY`; on `resolved` it is `null`.

Moving between alerting states updates the incident without notifying again. `degraded`, stale data and an unknown licence never open one. The monitor never generates an end-user alert.

## Scheduled tick

`runFeedMonitor(env, { plan, fetch, clock })` in `worker/handlers/feed-monitor.js` runs one tick. It is off unless `FEED_MONITOR_ENABLED` is exactly `1`. No trigger calls it, and the built-in plan is empty.

- **Due.** A probe runs once per `interval_ms`. A `Retry-After` answer holds that source until it has passed.
- **Budget.** Every attempt of the last 24 hours counts against the source's `daily_budget`. Retries stop when it is spent. A source without a budget is not probed.
- **Credentials.** A source may name only a `FEED_MONITOR_*` variable. If it is missing, the source reads `not-configured` and nothing is sent.
- **Incidents.** Open incidents are worked out from the stored results of earlier ticks, so nothing else is stored. `notify` holds one notice when an incident opens and one when it closes. Delivering them is not built.
- **Storage failure.** If results cannot be read, nothing is requested. If they cannot be stored, the tick fails without a notice and the next tick gives it.
- **Overlap.** Two ticks running at the same moment could both probe and both notify. The trigger must not overlap.
- **Retention.** Results older than 30 days are deleted.

`feedMonitorStatus(env, { plan, now, freshness })` returns the per-source rows from stored results, for the admin health view.

A source in the plan may name a `component`, `price_feeds` or `chain_reads`. The public status read uses it ([`public-status.md`](public-status.md), #820).

## Probe budget

Each probe attempt counts against the source's rate budget, so the worst case counts every retry (`max_attempts`). The suite asserts that every count fits its budget. The monitor's budgets below are a **share** of each vendor's published free-tier limit, leaving the rest for ingestion. They are provisional until the registers (#195/#204) set the real sources and keys.

| Source | Vendor limit (free tier, read 2026-12-11 from the official page) | Monitor budget | Share |
|---|---|---|---|
| Etherscan API V2 | 3 calls/s, 100,000 calls/day (docs.etherscan.io/rate-limits) | 500/day per probe, 1,000/day total | 1% |
| CoinGecko Demo | 100 calls/min, 10,000 calls/month (coingecko.com/en/api/pricing) | 33/day (≈ 1,000/month) | 10% of the month |
| DefiLlama | rate limited; no number published (api-docs.defillama.com) | 50/day, provisional | unknown |

CoinGecko sets the pace: a 15-minute interval (192 attempts/day ≈ 5,760/month) would use 58% of the Demo cap, so it is probed every 2 hours.

```json probe-plan
{
  "probes": [
    { "source_id": "etherscan_balance", "probes": 1, "interval_ms": 900000, "max_attempts": 3 },
    { "source_id": "etherscan_tip", "probes": 1, "interval_ms": 900000, "max_attempts": 3 },
    { "source_id": "coingecko", "probes": 1, "interval_ms": 7200000, "max_attempts": 2 },
    { "source_id": "defillama", "probes": 1, "interval_ms": 3600000, "max_attempts": 2 }
  ],
  "daily_budget": { "etherscan_balance": 500, "etherscan_tip": 500, "coingecko": 33, "defillama": 50 },
  "expected_per_day": { "etherscan_balance": 288, "etherscan_tip": 288, "coingecko": 24, "defillama": 48 }
}
```

## Isolation

- The monitor runs from no test and no deploy step, so a failing monitor cannot change `npm test` or a deploy. This suite only exercises the pure logic over replay datasets.
- It needs its own credentials reference, separate from ingestion's, so either can be revoked without affecting the other. That is part of the wiring change, and it depends on the vendor allowing separate keys.

## Fixtures

All of these are fixture-only (#332 datasets through `createReplay`, plus four inline entries).

| Fixture | Dataset | Expected |
|---|---|---|
| healthy | `clean-cohort-25` | `ok`, data `observed`, exactly one request per probe per tick |
| outage | `provider-timeout` | `failing` after 3, `degraded` after 1; with 2 retries still `failing`, 9 requests |
| rate limit | `partial` (429, `Retry-After: 30`) | `rate-limited`, not `failing`; an answering subject in the same dataset is `ok` |
| rate-limit envelope | inline (HTTP 200, `status: "0"`) | `rate_limited`, not `schema_drift` |
| other error envelope | inline (HTTP 200, `status: "0"`) | `upstream_error`, not `schema_drift` |
| malformed | `malformed-body` | `failing` with `malformed_body`, not retried |
| changed field name | inline (`result` → `balance`) | `schema-drift` |
| wrong chain | `wrong-chain` (chain id `0x89`) | `misconfigured`, incident opened |
| diverging | `conflicting-sources` (800 bp) | `diverging`; the corroborating source stays `ok` |
| verified empty | `verified-empty` | `ok`, data `observed_zero`, no incident |
| stale data | `stale` (tip 6 h old, stand-in tip budget) | `ok`, data `stale`, no incident |
| price data age | `conflicting-sources` (DefiLlama timestamp, real #146 `freshness()`) | `observed` just after; `stale` past the budget, with the source still `ok` |
| retry recovers | inline (timeout, then 200) | `ok`, `attempts` 2, `recovered_after_retry:2` |
| licence unknown | `clean-cohort-25`, no licence configured | `ok`, `licence` `unknown`, no incident |
| monitor not run | no recent run | `unknown` |
