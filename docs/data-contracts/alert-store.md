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
- Deferred rows whose quiet period has ended go out as one digest.
- Due retries are sent. Retries are bounded by `max_attempts`.

## Replay (`verifyReplay`)

Folds the stored observation log through `replay()` from the seed memory. The
seed defaults to `initialMemory()`; pass the legacy seed for rules created
before #221. It reports whether the rebuilt memory equals the stored memory and
whether every replayed event id is stored.

## Proposed tables (not a migration; slot to be allocated on #200)

```sql
CREATE TABLE alert_rule_state (
  rule_id     TEXT PRIMARY KEY REFERENCES alert_rules(id) ON DELETE CASCADE,
  version     INTEGER NOT NULL,
  memory_json TEXT NOT NULL,
  updated_at  INTEGER NOT NULL
);
-- CAS: UPDATE … SET version = version + 1 … WHERE rule_id = ? AND version = ?
-- (or INSERT … ON CONFLICT DO NOTHING for version 0), then the two inserts
-- below, as one D1 batch.

CREATE TABLE alert_events (
  id         TEXT PRIMARY KEY,           -- ast:<rule>:<type>:<at>
  rule_id    TEXT NOT NULL REFERENCES alert_rules(id) ON DELETE CASCADE,
  type       TEXT NOT NULL,
  at         INTEGER NOT NULL,
  detail_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE alert_observations (
  rule_id TEXT NOT NULL REFERENCES alert_rules(id) ON DELETE CASCADE,
  at      INTEGER NOT NULL,
  status  TEXT NOT NULL,
  value   REAL,
  reason  TEXT,
  PRIMARY KEY (rule_id, at)
);
```

`alert_deliveries` would need these columns to hold the #228 rows: `event_id`,
`status` widened to the #228 set, `reason`, `attempt`, `next_at`, `claimed_at`,
`until`, `message_id`, `duplicates`, `replayed_from`. Because of the
`status` CHECK, that is a table rebuild like 0011. It is listed here for session
03 to slot. It is not written.

## Retention (decided 2026-12-10)

Raw observations are kept for **30 days** (`OBSERVATION_RETENTION_DAYS`).
`pruneObservations(repo, rule, { now })` first replays the observations past
the cutoff onto the previous seed, then compacts them. `verifyReplay` starts
from that seed, so replay still verifies the retained window, and it reports
`window_start`. Events and delivery rows are not pruned by this; their
retention follows the existing retention prune.

A D1 adapter needs one more small table, or two columns on `alert_rule_state`:
`replay_seed_at` and `replay_seed_json`. The second form needs no extra slot.
