# Alert persistence contract (#221, #228)

Status: **fixture-only.** `worker/lib/alert-store.js` defines the repository
contract and an in-memory implementation; `worker/lib/alert-pipeline.js` runs
one tick end to end against it. Nothing here touches D1, a route, the cron or a
real channel. No migration is included: the table shapes below are a
proposal, and their slot is requested from session 03 on #200.

Builds on:
- `worker/lib/alert-state.js` (#221 part 1, PR #298) for evaluation;
- `worker/lib/alert-delivery.js` (#228 part 1, PR #325) for planning and dispatch.

This branch carries both until they land.

## Repository contract (`AlertRepository`, v1.1.0)

| Method | Rule |
|---|---|
| `loadRule(rule_id)` | `{ rule_id, version, memory }` or `null`. Version 0 means no row. |
| `commitTick({ rule_id, expected_version, memory, events, observation })` | One atomic write: memory compare-and-set on `version` (+1); events insert-or-ignore by `id`; observation insert-or-ignore by `(rule_id, at)`. On a version mismatch **nothing** is written and the result is `{ ok:false, conflict:true }`. |
| `observations(rule_id)` | The rule's observation log ordered by `at`, used for replay. |
| `getEvents(ids)` | Stored events among `ids`. |
| `listDeliveries({ event_ids?, user_id?, statuses?, since? })` | Delivery rows. |
| `insertDeliveries(rows)` | Insert-or-ignore by `id` (`dlv_` from event × channel); returns `{ inserted, existing }`. |
| `updateDelivery(id, expected_status, patch)` | Compare-and-set on `status`. |
| `claim(ids, now)` | All-or-nothing: each row is `queued`, or `retry_scheduled` with `next_at <= now`, and becomes `sending` with `claimed_at = now`. |
| `finish(ids, patch)` | Changes only rows still `sending`; throws if none was. |
| `get(id)` | Synchronous read used by `dispatch()`. |
| `getReplaySeed(rule_id)` | `{ at, memory }` written by compaction, or `null`. |
| `compactObservations(rule_id, cutoff_at, seed_memory)` | Atomic: delete observations older than `cutoff_at` and set the seed. A cutoff not later than the current seed changes nothing. Events and deliveries are never deleted here. |

`checkRepositoryContract(makeRepo)` runs 12 conformance checks. A D1 adapter
must pass the same checks unchanged before it is wired.

## Tick (`runTick`)

1. An inactive rule returns `paused` and writes nothing.
2. Load the memory, or seed it from the legacy `last_value` (`memoryFromLegacy`).
3. `step()`. A `duplicate` or `out_of_order` tick returns without writing.
4. `commitTick` with the loaded version. On a conflict, reload and step again, at most `max_commit_attempts` times (default 3). If every attempt conflicts, the result is `conflict_exhausted` and nothing is written.
5. Only the events this commit inserted are planned. An event id that already exists, for example after a memory rollback or a replayed tick, is never planned again.
6. Rows are persisted with insert-or-ignore or CAS. A message is dispatched only if this call persisted every one of its rows.

Missing data pauses the condition. A gap observation (`stale`, `unavailable`,
anything not in `USABLE_FOR_ALERTS`) is committed, because it moves coverage
timing, but it cannot raise or clear a breach. Coverage loss and restoration
are `info` events. `prefs.notify_coverage: false` records them without
planning a delivery.

`observed_zero` is data. For example, "no debt" clears a health-factor breach.

## Sweep (`sweep`)

Run per user on the same schedule:
- `sending` claims older than the lease become `failed: outcome_unknown` and are never resent.
- Deferred rows whose quiet period has ended go out as digests of at most `digest_max_items`.
- Due retries are sent. Retries are bounded by `max_attempts`.
- `queued` rows that no run claimed within the lease are sent.
- Retries and such rows wait (`held`) when a quiet period has started since.

`d1_budget` limits the storage calls of one run. Work is taken oldest first and
only when its claim and its outcome still fit, so nothing is sent that cannot be
recorded. The rest waits for the next run: the report has `waiting` and
`oldest_waiting_at`. `waiting: null` means that not even the reads fitted, so
nothing was read or written. Without `d1_budget` there is no limit. A digest of
120 alerts reserves about 250 calls. It takes fewer, because each step writes its
rows in one batch.

`more()` is for a caller that shares one budget between several steps
(`subject-alerts.js`): it is asked before each send. A message it refuses is
listed as `waiting` in `digest` or `retried`, and its rows are not claimed.

## Replay (`verifyReplay`)

Folds the stored observation log through `replay()` from the seed memory. The
seed defaults to `initialMemory()`; pass the legacy seed for rules created
before #221. It reports whether the rebuilt memory equals the stored memory and
whether every replayed event id is stored.

## Tables: migration 0040

The exact SQL is `migrations/0040_alert_store.sql`. Session 03 allocated the slot on #200 and moved the proposal there; only its header comment changed. Like every migration, it applies in production only when the owner runs `npm run migrate:remote`. It contains:
- `alert_rule_state`: memory with a version for compare-and-set, the commit's `write_token`, and the 30-day replay seed;
- `alert_events`: unique by `ast:` id;
- `alert_observations`: primary key `(rule_id, at)`;
- a rebuild of `alert_deliveries`, following 0011's create/copy/drop/rename pattern. It keeps every 0011 column and row. Its status CHECK becomes a superset of today's, and every #228 column it adds is nullable or defaulted, so the current cron's inserts and updates are unchanged.

`test/alert-store-d1.mjs` applies the proposal after every migration on
`main`, and runs it through `checkPopulatedUpgrade()` from
`test/migrations-order.mjs`. No table loses a row and no old-Worker probe changes.

## D1 adapter (`worker/lib/alert-store-d1.js`)

`new D1AlertStore(env.HEALTH_DB, { clock?, token?, hooks? })`. It passes
`checkRepositoryContract()` unchanged (12/12). It also gives **the same results
as the in-memory store** through one scenario that covers:
- breach, duplicate and out-of-order ticks;
- gap, stale value and coverage loss;
- verified zero;
- quiet hours across DST, with the digest;
- retry exhaustion;
- retention and replay.

**Atomic commit.** A D1 batch is one transaction but cannot branch. Each commit:
1. writes a fresh random `write_token` with its version compare-and-set (or the version-0 insert);
2. inserts each event and the observation only `WHERE EXISTS (… write_token = <token>)`.

A commit that loses the version check therefore writes nothing. The per-statement
`changes` count tells new event ids apart from duplicates.

**Claim** is one statement with a count guard, so either every id moves to
`sending` or none does. Duplicate ids in a claim are counted once, as in the
in-memory store.

**Cross-runtime check.** `test/alert-store-d1-limits.mjs` runs claims of 47,
48 and 150 ids (plus an unclaimable and an unknown id, which leave every row
untouched), finish of 150, reads of 101 ids, an insert of 101 rows, and a
120-event quiet-night digest through `runTick` and `sweep`, also in runs of at
most 60 calls, on the shim and,
with `--workerd`, on local workerd D1, and requires identical results. Against
the adapter before the fix below, both runtimes refused `claim(48 ids)` and
every 101-item read, and the insert wrote 101 rows and then threw.

**Bounded parameters (2026-12-15).** D1 refuses a statement with more than 100
bound parameters. Every variable-length id list (claim, finish, refresh,
`getEvents`, `listDeliveries`) is therefore bound as one JSON array and expanded
with `IN (SELECT value FROM json_each(?))`. A statement binds the same small
number of parameters whatever the batch size, and claim and finish stay single
atomic statements. Before this change:
- `claim` failed from 48 ids;
- `finish`, `getEvents` and `listDeliveries` failed above 100;
- `insertDeliveries` committed its rows and then threw while refreshing them.

`test/alert-store-d1.mjs` covers this with a 150-row batch, checked for parity
with the memory store. A claim that lists one id twice behaves as the memory
store does.

`test/alert-store-workerd.mjs` runs the same 150-row calls (insert, claim, a
refused re-claim, finish, list, `getEvents`, and an all-or-none 120-row claim
with one row not claimable) on workerd's own D1 (Miniflare, offline, every
migration applied as wrangler applies them) and checks the shim answers
identically. With the adapter from before this change, 7 of its checks fail on
workerd with `too many SQL variables`. It is a standalone suite, so
`test/workerd-runtime.mjs` is unchanged; its runner line is requested from
session 03 (#200).

**Delivery rows** keep queryable fields in columns and the whole object in
`row_json`. Updates merge the patch with `json_patch`. Rows written by the
current cron have no `row_json`; they read back with `legacy: true` and are
never claimed or resent by `sweep`.

**`get(id)`** must be synchronous for `dispatch()`. It reads a per-instance cache
that every delivery read and write refreshes.

**Not wired.** No cron or route uses the adapter yet. Wiring it into the scan
loop belongs to session 07 (#293) once the migration lands.

## Retention (decided 2026-12-10)

Raw observations are kept for **30 days** (`OBSERVATION_RETENTION_DAYS`).
`pruneObservations(repo, rule, { now })` first replays the observations past
the cutoff onto the previous seed, then compacts them. `verifyReplay` starts
from that seed, so replay still verifies the retained window, and it reports
`window_start`. Events and delivery rows are not pruned by this; their
retention follows the existing retention prune.

The D1 adapter keeps the seed in `alert_rule_state.replay_seed_at` and
`replay_seed_json`.
