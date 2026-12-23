# Node and provider health telemetry (#209)

Owner: #209. Version: 1.2.0 (see History)

| Part | Location |
|---|---|
| Health engine | `worker/lib/chain/health.js` |
| D1 store | `worker/lib/chain/health-store-d1.js`, on the **proposed** schema `test/fixtures/endpoint-health/proposed-endpoint-health.sql` (no migration slot yet) |
| Tests | `test/endpoint-health.mjs` (offline). They drive the #206 simulator through the #205 adapter and the #208 checkpointer. For each of the seven probed fixtures, the admin row is compared field by field with expected values for all seven groups. The expected values come from the fixture's own facts (endpoint head, finalized pointer, reads beyond the head, divergence rounds and the failover), not from the recorder. |

## Metrics per endpoint (registry id only)

| Group | Source |
|---|---|
| `last_verified` {number, hash, at} | Periodic probe: identity check, then `getHead` latest and finalized. On a `confirmation_depth` chain (no finalized tag, e.g. a UTXO network), `probeEndpoint(..., { policy })` takes finalized as head − depth from the same source through #208 `targetPointer`. Without a policy, finalized stays unknown rather than guessed |
| `head_lag_blocks`, `finalized_lag_blocks` | Against the best head of the chain among endpoints that are not quarantined, from observations inside the window. `null` when this endpoint's own head is missing or older than the window |
| `reorg_depth` {latest, max} | #208 `reorg` events |
| `latency[class].p95_ms` | Nearest-rank p95 per operation class over the window. Classes: head, block, state, logs, index. |
| `errors` {by_code, rate, requests} | The closed #205 error set |
| `divergence` {count, latest} | A finalized-block result compared with the reference endpoint. Without a hash on both sides nothing was compared, and an open incident stays open |
| `fallback` {state, last_switch_at} | #208 `failover` and `failback` events, plus quarantine. States: serving, standby, failed_over_from, failed_over_to, quarantined. A failback ends every failover on the chain, including those of endpoints passed through on the way. |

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

### The public stale envelope

`staleEnvelope({ block, blockTime, now, budget, lag, servedBy, preferred })` is
the envelope for a public or signed-in response built on chain data (#209 §5).
It is a pure function: the caller passes the block, the chain's freshness
budget (#109) and the lag from the recorder.

| Input | Meaning |
|---|---|
| `budget.seconds` | Maximum age of the block |
| `budget.head_lag_blocks` | Maximum head lag of the serving source |
| `budget.finalized_lag_blocks` | Maximum finalized lag of the serving source |

A null budget entry is not checked. Budget values are set after baseline
measurement; the tests use fixture values.

It returns `block_number`, `block_time` (ISO), `status`, `age_seconds`,
`stale_on` and `fallback_note`:
- `current` when every checked dimension is within budget;
- `stale` when any is over budget (`age`, `head_lag`, `finalized_lag` in
  `stale_on`), or when a budgeted lag cannot be measured (`head_lag_unknown`,
  `finalized_lag_unknown`). An unknown lag is never read as current;
- `unavailable` with no block, or no budget entry at all.

The block number and time are carried whatever the status, so a stale value
always says how old it is. The envelope names no endpoint, URL or host.
`withFreshness(body, envelope)` attaches it as `freshness` without changing the
body. `freshness()` (age only) remains for existing callers.

### Per-field staleness

`responseFreshness({ [field]: staleEnvelope args })` gives each chain-derived
field of a response its own envelope (for example one per chain). The response
status is the worst of them: `unavailable` over `stale` over `current`. It also
returns `stale_fields`, `unavailable_fields` and `oldest_block_time`, so one
stale field is never hidden behind a current one.

## Storage (D1, proposed)

`createD1HealthStore(db)` persists the admin-view rows. The table is
`endpoint_health_daily`, proposed in
`test/fixtures/endpoint-health/proposed-endpoint-health.sql`. The suite applies
it on top of the real migrations on the D1 shim. Production has no such table
until S03 grants a migration slot.

- **Bounded:** one row per endpoint per UTC day. `recordSnapshot(rows, now)`
  folds a snapshot into it in one batch of upserts, and `snapshots` counts the
  folds. Rows grow with endpoints × days, never with requests or probes.
- **Latest values** (health, reasons and the seven metric groups) are
  overwritten only by a snapshot at least as new as the stored one. A late or
  replayed snapshot cannot move them back.
- **Day maxima** accumulate in any order: head lag, finalized lag, reorg depth,
  p95 per class, and the worst health of the day.
- **Retention:** `prune({ retentionDays, now })` keeps the last
  `retentionDays` days. There is no default, because the duration is an open
  owner decision (#193 `retention-durations`).
- **Redaction:** ids that look like a URL, path or host are refused by the store
  (`location_shaped_id`) and again by the schema.

`latest(endpointId)` and `history(endpointId, { fromDay, toDay })` return rows
in the recorder's metrics shape. The probe error text is not stored; its code
is in `reasons`.

## Drill-down

`sourceTrace(store, number, index)` takes a #208 checkpoint store and returns, for a published observation:
- its block number and hash;
- the endpoint and attempt that supplied it;
- whether it is canonical at the checkpoint.

## Redaction

`adminHealthView` reads registry ids and states only. Locators, credentials and hostnames are never read or returned, and a test scans the payloads for them.

## Not yet covered

- **Migration slot** for `endpoint_health_daily` (requested from S03 via #200),
  and a scheduled probe that calls `recordSnapshot` (S07 scan loop).
- **Retention duration** for the daily rows: an owner decision (#193).
- **The admin "Nodes and providers" section:** `admin/index.html`, a shared layout (#244 UI).
- **Public responses:** calling `staleEnvelope` / `responseFreshness` from the
  public and signed-in handlers (S07 read API, S03 routes) and showing the
  markers on the page (S05). No chain-derived public response exists yet.
- **Rendered-page checks** at desktop width and at 390px, which arrive with the UI.
- **Real thresholds and budgets**, after baseline measurement.
- **Health-aware routing:** a shared-router edit, deferred.

## History

- 1.2.0 (S09, #209): D1 store on a proposed schema, one row per endpoint per
  UTC day; latest values only move forward, day maxima fold in any order;
  retention passed by the caller (no default).
- 1.1.0 (S09, #209): `staleEnvelope` (age, head lag and finalized lag against
  the chain budget; unknown lag is stale), `responseFreshness` (per-field
  staleness), `withFreshness`; per-fixture value assertions for all seven
  fields.
- 1.0.0 (#209, PR #384): recorder, evaluation, notifications, admin view,
  `freshness`, drill-down.
