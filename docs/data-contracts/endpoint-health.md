# Node and provider health telemetry (#209)

Owner: #209.

| Part | Location |
|---|---|
| Health engine | `worker/lib/chain/health.js` |
| Tests | `test/endpoint-health.mjs` (offline). They drive the #206 simulator through the #205 adapter and the #208 checkpointer. For each of the seven probed fixtures, the admin row is compared field by field with expected values for all seven groups. The expected values come from the fixture's own facts (endpoint head, finalized pointer, reads beyond the head, divergence rounds and the failover), not from the recorder. |

## Metrics per endpoint (registry id only)

| Group | Source |
|---|---|
| `last_verified` {number, hash, at} | Periodic probe: identity check, then `getHead` latest and finalized. On a `confirmation_depth` chain (no finalized tag, e.g. a UTXO network), `probeEndpoint(..., { policy })` takes finalized as head − depth from the same source through #208 `targetPointer`. Without a policy, finalized stays unknown rather than guessed |
| `head_lag_blocks`, `finalized_lag_blocks` | Against the best verified head of the chain |
| `reorg_depth` {latest, max} | #208 `reorg` events |
| `latency[class].p95_ms` | Nearest-rank p95 per operation class over the window. Classes: head, block, state, logs, index. |
| `errors` {by_code, rate, requests} | The closed #205 error set |
| `divergence` {count, latest} | A finalized-block result compared with the reference endpoint |
| `fallback` {state, last_switch_at} | #208 `failover` and `failback` events, plus quarantine. States: serving, standby, failed_over_from, failed_over_to, quarantined. |

**Storage is bounded:**
- one latency ring per operation class (`ringSize`);
- error buckets per minute, for the window only;
- no rows per request.

`footprint()` reports the entry counts, and a test asserts them.

## Evaluation

The result is one of `healthy`, `degraded`, `unhealthy` or `unknown`.

Thresholds come from the registry and are set after baseline measurement. The test uses fixture values only. A null threshold is not evaluated.

| Result | When |
|---|---|
| `unknown` | Never probed, or the last probe is older than `probeIntervalMs`. Never shown as healthy. |
| `unhealthy` | Any of: a failed probe, quarantine, an open divergence incident, head lag above the maximum, or an error rate above the maximum. |
| `degraded` | Any of: head lag above the degraded threshold, an error rate above the degraded threshold, or p95 above the limit for an operation class. |

**Operator notifications** go out for unhealthy, divergence and failover events, once per incident. An incident closes when the condition clears. Replaying the same events sends nothing new.

## User-visible staleness

`freshness({ block, blockTime, now, budgetSeconds, servedBy, preferred })` returns:
- `block_number`
- `block_time` (ISO)
- `status`: `current`, `stale`, or `unavailable` (no budget configured)
- `age_seconds`
- `fallback_note`, a plain-language note shown while a backup source serves

## Drill-down

`sourceTrace(store, number, index)` takes a #208 checkpoint store and returns, for a published observation:
- its block number and hash;
- the endpoint and attempt that supplied it;
- whether it is canonical at the checkpoint.

## Redaction

`adminHealthView` reads registry ids and states only. Locators, credentials and hostnames are never read or returned, and a test scans the payloads for them.

## Not yet covered

- **D1 storage** of the aggregates: a migration slot via #200, with retention per #193.
- **The admin "Nodes and providers" section:** `admin/index.html`, a shared layout (#244 UI).
- **Public responses:** adding the freshness fields to the public handlers (shared handlers, coordinated via #200).
- **Rendered-page checks** at desktop width and at 390px, which arrive with the UI.
- **Health-aware routing:** a shared-router edit, deferred.
