# Read-only feed monitor: probes and status (#201)

Contract version: **1** · Module: `worker/lib/source-monitor.js` · Tests: `test/source-monitor.mjs` · Fixtures: #199 replay datasets

The monitor watches upstream feeds separately from the product paths that use them. It is a pure module with an injected `fetch`. It reads upstreams and returns result rows. It imports no observation, cohort, score or alert writer (a static check enforces this), and it holds no binding.

The following are later changes, each coordinated with its owner:

- persistence in a `source_probe_results` table (#200 slot);
- the admin health section (`/api/admin/health`, where session 07 is adding queue lag in #287);
- the cron entry or separate Worker (#193);
- operator notification wiring;
- the probe list from the source and provider registries (#195, #204).

## Probe result

`probeOnce(fetch, probe, { clock })` takes a probe `{ source_id, probe_id, request, shape, value_path? }` and returns:

`{ source_id, probe_id, request, at, ok, latency_ms, http_status, error, drift, value }`

- `request` is the credential-free identity (#194). **No URL and no credential is ever stored.**
- `error` is one of `timeout`, `network`, `http_error`, `malformed_body`, `schema_drift`.
- `drift` lists `missing` and `wrong_type` field paths against the recorded `shape`. Extra fields are not drift.

## Per-source state

`aggregate(sources, results, cfg)` returns one row per source:

`{ source_id, state, reasons[], last_success, last_failure, consecutive_failures, latest_latency_ms, schema_drift, diverging, divergence_bp }`

| State | When |
|---|---|
| `ok` | The last probe succeeded, it was within the latency threshold, and the source agrees with its corroborating source. |
| `degraded` | Some recent failures, but fewer than `failAfter` in a row; or a slow success. |
| `failing` | At least `failAfter` consecutive failed probes. |
| `schema-drift` | The last response does not conform to the recorded shape, for example a renamed field. |
| `diverging` | The primary and corroborating values differ by more than `divergenceTolBp`. |
| `not-configured` | The source is not configured, so nothing is probed. |
| `unknown` | The monitor has not run within two intervals (or never ran), or the source has no results. The monitor's own staleness wins: a source is never shown `ok` on old results. |

When several conditions hold, the most severe is reported: `unknown` > `failing` > `schema-drift` > `diverging` > `degraded` > `ok`. Every condition still appears in `reasons`.

**Tolerances and intervals are provisional** (`failAfter` 3, latency 5 s, divergence 200 bp, interval 15 min). They are set from a baseline measurement before being approved.

## Notification: once per incident

`incidentUpdates(prevIncidents, rows, { now })` produces at most one notification per transition:

- `opened` when a source first enters an alerting state (`failing`, `schema-drift`, `diverging` or `unknown`);
- `resolved` when the source leaves it.

Moving between alerting states updates the incident without notifying again. The monitor never generates an end-user alert.

## Probe budget

Each probe counts against the source's rate budget. This plan is provisional and covers only the synthetic sources. Real sources and budgets come from the registers (#195/#204), and the suite asserts that every count fits its budget:

```json probe-plan
{
  "probes": [
    { "source_id": "synthetic_feed_a", "probes": 2, "interval_ms": 900000 },
    { "source_id": "synthetic_feed_b", "probes": 2, "interval_ms": 900000 }
  ],
  "daily_budget": { "synthetic_feed_a": 500, "synthetic_feed_b": 500 },
  "expected_per_day": { "synthetic_feed_a": 192, "synthetic_feed_b": 192 }
}
```

## Isolation

- The monitor runs from no test and no deploy step, so a failing monitor cannot change `npm test` or a deploy. This suite only exercises the pure logic over replay datasets.
- It needs its own credentials reference, separate from ingestion's, so either can be revoked without affecting the other. That is part of the wiring change, and it depends on the vendor allowing separate keys.

## Fixtures

| Fixture | Dataset | Expected |
|---|---|---|
| healthy | `clean` | `ok` |
| timeout | `timeout` | `failing` after 3, `degraded` after 1 |
| HTTP error | `partial` (404) | `failing` |
| changed field name | inline replay entry (`price_usd` → `priceUsd`) | `schema-drift` |
| diverging | `conflicting` (800 bp) | `diverging` |
| monitor not run | no recent run | `unknown` |
