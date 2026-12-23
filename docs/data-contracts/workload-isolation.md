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
   - `at` is the operation's own time (for a queue message, its enqueue time) and defaults to `now`. A redelivery must carry the same `at`: op ids are de-duplicated inside the window record for `at`, in the same atomic update that books the spend.
2. `commit(store, policy, decision, {now, used?})` books the calls actually used. These are capped at the hold, and the booking is made even after the hold has lapsed, because the calls did happen.
3. `release(store, policy, decision, {now})` drops the hold without spending it.

Both settle calls take the decision object that `reserve` returned.

Only what de-duplication needs is recorded, as a compact entry (`lane`, `cost`, `admitted`, `reason`, `settled`). The record is one D1 row, so it must stay small.

| Decision | Recorded? | On redelivery |
|---|---|---|
| admitted with a cost | yes | the first decision, as `duplicate_op` |
| customer refusal | yes, up to `maxOpsPerRecord(limit)` = 4 × limit + 64 entries; every refusal is still counted | the first decision, as `duplicate_op` |
| background refusal | no: it changed nothing | decided afresh |
| admitted with no cost | no: it holds nothing | decided afresh |
| refusal that depends only on the request (origin, kill switch, environment, replay conditions, unknown provider) | no | the same refusal, recomputed |

## Ledger store

The store interface is `update(key, fn)`. It applies `fn(record | null) → {doc, result}` atomically and returns `result`. `fn` is synchronous and pure, so a store may run it again after a conflict.

| Store | Scope | Use |
|---|---|---|
| `memoryStore()` | one isolate | tests, single invocations |
| `d1LedgerStore(env, {readCheckpoint, advanceCheckpoint})` | shared across isolates | production, once routed |

`d1LedgerStore` keeps one row per key in the existing `job_checkpoints` table (migration 0016), under job `lane-ledger`, with the record as JSON in `cursor`.
- It uses compare-and-set on `version` through `worker/lib/jobs.js`.
- A conflict re-reads and re-applies, up to `maxAttempts` (5).
- It needs **no new table, binding or migration slot**. This follows the data-plane record (#193): ordering is met by D1 compare-and-set, and Durable Objects were rejected there as a second state store.

`pruneLedger(env, {before})` deletes `lane-ledger` rows last written before a cutoff and touches no other job's checkpoints. The proposed retention is one day, since a window lasts a minute; scheduling the prune belongs to S03.

**Ledger unavailable.** The store can be unavailable: a read or write fails, a record is corrupt, or contention persists. The proposed default, for the owner to confirm, is:

| Lane | Behaviour |
|---|---|
| `customer` | admitted with reason `ledger_unavailable` and `degraded: true`; the provider's own limit still applies |
| `ingest`, `backfill` | refused |
| `replay` | refused |

A settle that cannot reach the store reports `ledger_unavailable`, and the hold lapses on its own. A corrupt record is never overwritten.

## Rules, each with its fixture

| Rule | Fixture |
|---|---|
| Background cannot take the customer reserve; customers can still fill the window. | `background-cannot-take-reserve` |
| Backfill is capped at its share and leaves the rest to forward ingestion. | `backfill-under-forward-ingestion` |
| Customer use at `pressure` sheds background until the next window. | `customer-pressure-sheds-background` |
| A refused customer reservation sheds background for the rest of the window. | `refused-customer-sheds-rest-of-window` |
| A redelivered admitted `op_id` returns its first decision and charges once; a second commit is a no-op. | `duplicate-delivery-charged-once` |
| An interrupted job's hold lapses after `hold_ms`. | `interrupted-job-hold-lapses` |
| A charge stamped with an earlier window (`at`) is booked to that window. | `out-of-order-charge-books-its-own-window` |
| Lanes run only from their allowed origins; an unknown lane or provider is refused. | `lane-origin-rules` |
| Replay is off by default, dataset-only, sink-isolated and limited to cleared datasets. | `replay-isolation` |
| A non-production environment cannot ingest or backfill from a live provider. | `preview-cannot-ingest-live` |
| An operator can switch a lane off. | `kill-switch` |
| Release returns capacity; a commit charges what was used; an unknown op is refused. | `release-returns-capacity` |

The test also covers:

- 200 seeded interleavings: a customer request inside the reserve is never refused. Spend plus live holds never exceed the limit, the background cap or the backfill share.
- What a record keeps: compact entries; no entry for a refused background op or a zero-cost admit; 300 refused customer calls counted with entries capped.
- The shared D1 ledger on the SQLite D1 shim with all migrations applied:
  - the same decisions as the in-memory store;
  - two isolates racing for the background budget: one CAS conflict, exactly one admitted;
  - bounded retries under contention, the unavailable defaults, a corrupt record left untouched;
  - pruning that touches only `lane-ledger` rows.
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
| `ledger_unavailable` | The ledger store could not complete the update. A customer call is admitted, flagged `degraded`; every other lane is refused. |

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
- Any `ledger_unavailable`. A customer call admitted while degraded is not counted against the window.

## Job loops (opt-in)

`runScheduledIngest` (`worker/handlers/ingest.js`) and `runBackfillTick` (`worker/lib/backfill.js`) take an optional `opts.admission = { store, policy }`. Forward ingestion passes it on to the backfill it runs.

- **Before each provider page:** `admitCall()` reserves `costPerPage` in the `ingest` or `backfill` lane, origin `scheduled`.
  - The op id is `opId(lane, partition, cursor, now)`: one id per page per tick.
- **Refused page:**
  - It is not fetched and is not an attempt. No backoff, no `failing_since`, the cursor is kept, and no backfill gap is recorded.
  - The partition yields, and the page is read again on the next tick.
  - The report shows the refusal: `reason: "lane:<reason>"` for ingest, `lane_refused: "<reason>"` for a backfill partition.
- **After the page:** `settleCall()` commits what the page reports in `subrequests`. An adapter that throws is charged `costPerPage`, because the call may have been spent. The commit never leaves a hold open.
- **Admission off:** without `opts.admission` both loops behave exactly as before.
  - The scheduler (`worker/index.js`) does not pass it yet. Passing a `d1LedgerStore` there is the S03 wiring below.
- **Data is never changed.** Admission only delays pages. `test/lane-admission-jobs.mjs` checks that staging rows after a throttled pass are byte-identical to an unthrottled pass, with no page fetched twice.

## Dependencies (not in this change)

- **Ledger behaviour when unavailable.** The owner confirms the fail-open (customer) and fail-closed (background, replay) default above.
- **Provider limits.** These are the real per-plan limits, held by the owner.
- **Routing (S03).** S03 calls `reserve`/`commit` around provider calls in `worker/index.js`, the cron dispatcher and the queue consumer.
- **Queues (M1, `docs/architecture/data-plane.md`).** A replay runs from a queue or admin origin only once a queue binding exists.
