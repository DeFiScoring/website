# Data contract: workload isolation (lane admission)

Owners: #144 (separate budgets), #145 (backfill beside forward ingestion), #197 (replay). Claimed under DFS-20261218-S15 on #200.

| | |
|---|---|
| Module | `worker/lib/workload-isolation.js` (version `1`) |
| Tests | `test/workload-isolation.mjs` |
| Fixtures | `test/fixtures/workload-isolation/scenarios.json` |
| Status | proposed |

The module is unrouted and inert. Nothing calls it until S03 wires it into `worker/index.js`, and replay stays off unless `REPLAY_ENABLED` is `"true"`.

## Why

Customer reads, scheduled ingestion, backfills and replays all call the same upstream providers, and each provider has one rate limit. Without a rule, a large backfill or a replay can use up a provider's window. The customer request that comes next then fails, or is served stale data.

This contract decides which lane may spend from a provider's window, and how much. It covers only the decision. Durable shared counting needs a binding, which is an owner decision (see Dependencies).

## Lanes

| Lane | Allowed origins | Budget |
|---|---|---|
| `customer` | `request` | Served first; may use the whole window. |
| `ingest` | `scheduled`, `queue` | The window minus the customer reserve. |
| `backfill` | `scheduled`, `queue`, `admin` | At most `backfill_share` of what ingest may use, and inside the same background cap. Forward ingestion therefore always has the rest. |
| `replay` | `queue`, `admin` | No provider budget. Reads committed datasets only and writes only to a `replay:<name>` sink. |

The `test` origin is accepted for every lane, for fixtures only.

### Per-provider caps

All caps are integers, computed exactly from decimal-string ratios:

```
reserve    = max(1, floor(limit × customer_reserve_ratio))
background = limit − reserve
backfill   = floor(background × backfill_share)
pressure   = max(1, floor(reserve × pressure_threshold))
```

The defaults are a window of 60 s, a reserve ratio of `0.4`, a backfill share of `0.5`, a hold of 120 s and a pressure threshold of `0.8`. They are placeholders. The real per-provider limits come from the provider plans, which the owner holds, and no limit is committed here.

### Shedding

Background lanes (`ingest` and `backfill`) shed for the rest of a window in two cases:

- customer use in that window has reached `pressure`;
- any customer reservation was refused in that window.

## Two-phase spending

1. `reserve(store, policy, {op_id, lane, provider, cost, now, at?}, ctx)`
   - returns a decision;
   - when admitted, records a hold under `op_id`.
2. `commit(store, policy, op_id, {now, used?})` books the calls actually used. These are capped at the hold, and the booking is made even after the hold has lapsed, because the calls did happen.
3. `release(store, policy, op_id, {now})` drops the hold without spending it.

The ledger store interface is `{ get(key), put(key, value) }`. `memoryStore()` holds state per isolate and is meant for tests and single invocations only.

## Rules, each with its fixture

| Rule | Fixture |
|---|---|
| Background cannot take the customer reserve; customers can still fill the window. | `background-cannot-take-reserve` |
| Backfill is capped at its share and leaves the rest to forward ingestion. | `backfill-under-forward-ingestion` |
| Customer use at `pressure` sheds background until the next window. | `customer-pressure-sheds-background` |
| A refused customer reservation sheds background for the rest of the window. | `refused-customer-sheds-rest-of-window` |
| A redelivered `op_id` returns its first decision and charges once; a second commit is a no-op. | `duplicate-delivery-charged-once` |
| An interrupted job's hold lapses after `hold_ms`. | `interrupted-job-hold-lapses` |
| A charge stamped with an earlier window (`at`) is booked to that window. | `out-of-order-charge-books-its-own-window` |
| Lanes run only from their allowed origins; an unknown lane or provider is refused. | `lane-origin-rules` |
| Replay is off by default, dataset-only, sink-isolated and limited to cleared datasets. | `replay-isolation` |
| A non-production environment cannot ingest or backfill from a live provider. | `preview-cannot-ingest-live` |
| An operator can switch a lane off. | `kill-switch` |
| Release returns capacity; a commit charges what was used; an unknown op is refused. | `release-returns-capacity` |

The test also covers:

- 200 seeded interleavings: a customer request inside the reserve is never refused. Spend plus live holds never exceed the limit, the background cap or the backfill share.
- A replay of `clean-cohort-25` through `applyBatch`:
  - it is applied to the replay sink only, at zero provider cost;
  - the provider windows, customer spend included, are byte-identical afterwards;
  - the published store is byte-identical;
  - a redelivery is a duplicate;
  - an interrupted replay is retried to the same bytes;
  - a reversed batch gives the same contents.

## Decisions and reasons

| Reason | Meaning |
|---|---|
| `ok` | Admitted. |
| `duplicate_op` | `op_id` already decided; the first decision is returned (`first_reason`). |
| `unknown_lane`, `unknown_origin`, `unknown_provider` | Not in the policy. |
| `invalid_cost`, `invalid_op_id` | Input shape. |
| `lane_not_allowed_from_origin` | For example, a backfill or replay started inside a customer request. |
| `provider_window_full` | Would exceed the provider limit. |
| `customer_reserve_protected` | Background would enter the customer reserve. |
| `backfill_share_exhausted` | Backfill would exceed its share. |
| `shed_for_customer_pressure` | Background sheds while customers need the window. |
| `replay_disabled` | `REPLAY_ENABLED` is not `"true"`. |
| `replay_requires_dataset_transport` | Replay asked for a live provider. |
| `replay_sink_not_isolated` | The sink is not `replay:<name>`, names a published store, or was not supplied. |
| `dataset_not_cleared_for_replay` | The dataset's class is not `synthetic`, `redistributable` or `owner-cleared`. `restricted` data stays local (see `test/lib/replay.mjs` `PERMITTED_USE`). |
| `non_production_live_ingest` | `ENVIRONMENT` is not `production` and `INGEST_ALLOW_NON_PRODUCTION` is not `1` (the same rule as `worker/handlers/ingest.js`). |
| `lane_switched_off` | The lane is listed in `switched_off`. |

## Observability

The module emits one structured line per decision, built by `logLine(decision, {job})`. The line carries no subject, address, op id, locator, URL or credential. The fields are:

| Field | Value |
|---|---|
| `event` | `lane_admission` |
| `v` | contract version |
| `job` | the caller's job name, or null |
| `lane` | lane |
| `provider` | provider id from the policy |
| `window` | window index |
| `admitted` | boolean |
| `reason` | one of the reasons above |
| `cost` | calls requested |
| `used_customer` | customer spend plus live holds in the window |
| `used_background` | ingest plus backfill spend plus live holds |
| `reserve` | customer reserve |
| `limit` | provider limit |

Proposed alerts (operational, owner-configured):

- Any `provider_window_full` on the `customer` lane.
- `shed_for_customer_pressure` on more than half the windows in an hour, which means the reserve is too small or customer demand has grown.
- A backfill held at `backfill_share_exhausted` for more than a day, which means the backfill window needs re-planning.
- Any replay decision that is not `ok`, `duplicate_op` or `replay_disabled`.

## Dependencies (not in this change)

- **Durable shared ledger.** It needs a Durable Object (one per provider; this is the natural fit) or a D1 table plus a migration slot. Either is an owner decision. Slot 0056 is taken, so none is requested here.
- **Provider limits.** These are the real per-plan limits, held by the owner.
- **Routing (S03).** S03 calls `reserve`/`commit` around provider calls in `worker/index.js`, the cron dispatcher and the queue consumer.
- **Queues (M1, `docs/architecture/data-plane.md`).** A replay runs from a queue or admin origin only once a queue binding exists.
