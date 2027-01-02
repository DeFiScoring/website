# Node and provider health telemetry (#209)

Owner: #209. Version: 1.4.0 (see History)

| Part | Location |
|---|---|
| Health engine | `worker/lib/chain/health.js` |
| D1 store | `worker/lib/chain/health-store-d1.js`, table `endpoint_health_daily` (`migrations/0089_endpoint_health.sql`) |
| Stored health as served | `worker/lib/chain/health-view.js`, on `GET /api/admin/nodes` and `GET /api/admin/nodes/{id}` |
| Page | `/admin/nodes/`: see [`admin-nodes-view.md`](admin-nodes-view.md) |
| Store, route and page tests | `test/endpoint-health-admin.mjs` (node:sqlite and local workerd D1), `test/endpoint-health-browser.cjs` (Chromium, 1280px and 390px) |
| Tests | `test/endpoint-health.mjs` (offline). They drive the #206 simulator through the #205 adapter and the #208 checkpointer. For each of the seven probed fixtures, the admin row is compared field by field with expected values for all seven groups. The expected values come from the fixture's own facts (endpoint head, finalized pointer, reads beyond the head, divergence rounds and the failover), not from the recorder. |

**Nothing writes stored health in production.** Only the scheduled probe (below)
calls the writer, nothing binds the Durable Object that runs it, and production does not have the table until migration 0089 is
applied. Until both change, the console reads "Unknown" for every endpoint.
Starting the probe is an owner decision.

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

## Storage (D1)

`createD1HealthStore(db)` persists the admin-view rows in
`endpoint_health_daily` (migration 0089, additive).

- **Bounded:** one row per endpoint per UTC day. `recordSnapshot(rows, now)`
  folds a snapshot into it in one batch of upserts, and `snapshots` counts the
  folds. Rows grow with endpoints × days, never with requests or probes.
  Latency classes and error codes are closed sets and every text column has a
  size limit, so a row is bounded too (under 2 KB of text when full).
- **Latest values** (health, reasons and the seven metric groups) are
  overwritten only by a snapshot at least as new as the stored one. A late or
  replayed snapshot cannot move them back. Writing the newest snapshot again
  does not count twice.
- **Day maxima** accumulate in any order: head lag, finalized lag, reorg depth,
  p95 per class, and the worst health of the day.
- **Retention:** `prune({ retentionDays, now })` keeps the last
  `retentionDays` days. There is no default, because the duration is an open
  owner decision (#193 `retention-durations`).
- **Redaction:** the store refuses a URL, path, IP address, `localhost` or
  credential reference in any field (`location_shaped_id`,
  `location_shaped_reason`, `value_invalid`), and the schema refuses a URL in
  every column. An endpoint id may contain dots, so a host name used as an id is
  not caught here: ids are chosen in the registry.

`latest(endpointId)` and `history(endpointId, { fromDay, toDay })` return rows
in the recorder's metrics shape. The probe error text is not stored; its code
is in `reasons`.

### Recording a snapshot

`recordHealthSnapshot({ recorder, endpoints, thresholdsFor, store, now })` takes
one snapshot of the recorder and stores it. It never throws, so it cannot stop
the caller's own work. It returns `{ ok, written, attempts, refused, error }`.

| `error` | Meaning | Retried |
|---|---|---|
| `null` | Written. `ok` is still false when a row was refused | |
| `write_failed` | The database failed on every try | Up to 3 tries (at most 5), waiting 100 ms, then 200 ms |
| `write_refused` | The schema refused a value | No |
| `table_missing` | Migration 0089 is not applied | No |
| `snapshot_failed` | The snapshot could not be built | No |

One refused row is listed by its index and does not stop the others. The
database's message is never returned or logged.

## Stored health on the admin node routes

Both node routes carry `health` next to what they already returned, behind the
same `registry.read` permission:

```
"health": {
  "status": "ok" | "not_recorded" | "unavailable",
  "probe_interval_ms": 150000,
  "rows": [{ "endpoint_id", "health", "reasons", "age_ms", "metrics" }]
}
```

| Case | Answer |
|---|---|
| Table missing, or the read failed | 200, `unavailable`, no rows. The rest of the answer is unchanged |
| Nothing stored for an endpoint | `unknown`, reason `not_recorded` |
| Last probe older than the probe interval, never made, or dated ahead of the clock by more than the interval | `unknown`, reason `stale_or_never_probed`. Only the last verified block and the probe time are served, both dated |
| Stored row malformed, or healthy without a good probe | `unknown`, reason `record_unreadable`. Other rows are unaffected |

Values are copied by name through closed sets and shape checks, so a location
written to the table by hand is dropped, not served.

**The interval** is 150 seconds (`DEFAULTS.probeIntervalMs`). The probe runs once a minute, so one late or missed
round does not read as unknown, and two do.

## The scheduled probe

`worker/lib/chain/node-probe.js` measures the nodes of one chain. `NodeControllerDO` (see
[`ha-controller.md`](ha-controller.md)) runs it on its one-minute alarm, before the controller's own tick. **Nothing
binds that class.**

- **Each round** reads identity, latest and finalized head from every registered endpoint in the topology that is not
  retired, then the block at the chain's finalized checkpoint, and records one snapshot.
- **The window is durable.** `recorder.dump()` and the recorder's `saved` option carry it over. The object keeps one
  entry per endpoint in its own storage, so p95 and the error rate cover the whole window also after an eviction. A
  damaged entry is dropped, and its endpoint reads unknown.
- **Another network, or another block at the checkpoint:** the automatic guard quarantines the endpoint, which gives the
  operator a notice. If no node has the checkpoint's block, the checkpoint may be what is wrong. Then every node reads
  unhealthy, but none is quarantined, because only a person can undo that.
- **Thresholds:** only `max_head_lag_blocks` from the registry is applied. The others wait for a measured baseline.

## Routing on health (off)

`healthGate(rows, { enabled, unknown })` returns `isHealthy(endpointId)`. Without `enabled: true` every endpoint stays
eligible. Switched on, it refuses unhealthy endpoints and keeps degraded ones, and the caller must say what to do with
`unknown`.

The node controller uses it when `NODE_HEALTH_ROUTING` is set. **It is not set**; choosing a value is an owner decision:

| Value | Unhealthy node | Unmeasured node |
|---|---|---|
| not set | used | used |
| `allow_unknown` | not used | used, so a stopped probe stops nothing |
| `refuse_unknown` | not used | not used |
| anything else | the host refuses to start | |

An unhealthy node keeps its session. The route moves at the next tick, and comes back without a new session if nothing
else serves. If every node is unhealthy, nothing is read. The other router (`createRouter`) does not use the gate.

## Drill-down

`sourceTrace(store, number, index)` takes a #208 checkpoint store and returns, for a published observation:
- its block number and hash;
- the endpoint and attempt that supplied it;
- whether it is canonical at the checkpoint.

## Redaction

`adminHealthView` reads registry ids and states only. Locators, credentials and hostnames are never read or returned, and a test scans the payloads for them.

## Not yet covered

- **Applying migration 0089** to production, and binding and starting the probe.
  Both are owner decisions.
- **Delivering operator notices** (#209 §6): the recorder raises each once per
  incident in memory; nothing sends them.
- **Retention duration** for the daily rows: an owner decision (#193).
- **Public responses:** calling `staleEnvelope` / `responseFreshness` from the
  public and signed-in handlers (S07 read API, S03 routes) and showing the
  markers on the page (S05). No chain-derived public response exists yet.
- **Rendered-page checks of the public `stale` marker**, which arrive with those responses.
- **Real thresholds and budgets**, after baseline measurement.
- **Health-aware routing:** it exists for the node controller and is off (above).

## History

- 1.4.0 (#209): scheduled probe, durable window, routing on health for the node controller, off; the probe interval is
  150 seconds.
- 1.3.0 (#209): migration 0089; stored health on the admin node routes and page;
  `recordHealthSnapshot`; `healthGate`, off; stricter shape checks in the store.
- 1.2.0 (S09, #209): D1 store on a proposed schema, one row per endpoint per
  UTC day; latest values only move forward, day maxima fold in any order;
  retention passed by the caller (no default).
- 1.1.0 (S09, #209): `staleEnvelope` (age, head lag and finalized lag against
  the chain budget; unknown lag is stale), `responseFreshness` (per-field
  staleness), `withFreshness`; per-fixture value assertions for all seven
  fields.
- 1.0.0 (#209, PR #384): recorder, evaluation, notifications, admin view,
  `freshness`, drill-down.
