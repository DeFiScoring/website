# Alert rule state (#221)

Module: `worker/lib/alert-state.js` (pure). Tests: `test/alert-state.mjs`.
Status: **contract proposed; evaluator only.** Storage (migration or
`alert_rule_state` table), cron wiring, the API read model and the dashboard
chip are not part of this slice yet.

## Two dimensions per rule

| Field | Values | Changes on |
|---|---|---|
| `state` | `armed`, `breached`, `cleared` | usable observations only |
| `coverage` | `ok`, `gap`, `lost` | every tick |

The issue lists `no_data` as a state. Here it is a separate coverage
dimension, so that a gap never overwrites the condition. The UI chip "no data
(since, reason)" is derived from `coverage != ok`, `gap_since` and
`last_reason`. "Never evaluated" is `last_tick_at == null`. "Cooling down" and
"paused" stay where they are (delivery and rule rows).

## Memory (persisted JSON, version `v: 1`)

`state`, `state_since`, `last_observed_value`, `last_observed_at`,
`last_status`, `last_reason`, `last_tick_at`, `pending` (`{toward, since,
ticks}` while a dwell runs), `coverage`, `gap_since`. Times are epoch ms.

## Observation (one per tick)

`{ at, status, value, reason?, beyond?, missing? }`. `status` uses the #119 words.

- Usable for alerts: `observed`, `observed_zero`, `partial`.
- A gap: `stale`, `unavailable`, `insufficient`, `unpriced`, `demo`,
  `conflicting`, plus a missing or unknown status. `stale` is a gap here even
  though #119 lets a total use it: a stale value must not raise or clear a
  breach.
- `value: null` with a usable status is **observed none** (for example no
  leveraged position). It is recorded, never breaches, clears an open breach,
  and never raises coverage loss.
- `beyond` and `missing` are for lists: the ids of the members not on the clear
  side, and of the members without a usable value. While the rule is
  `breached`, a clear value is a gap (`past_limit_member_missing`) if a member
  in `memory.beyond` is in `missing`: that member has not recovered, it cannot
  be read. A member that is no longer in the list does not hold the rule.

## Rules

- **Hysteresis.** `trigger` (legacy `threshold`) and `clear`: an absolute level
  or `{ pct }` of the trigger, on the safe side. The default is
  `clear = trigger`, which is the pre-#221 behaviour. For `below`, a breach is
  `v < trigger` and a clear is `v >= clear`; `above` mirrors this. Values
  inside the band hold the current state.
- **Dwell.** `dwell.{trigger,clear}_{ticks,secs}`. A transition needs N
  consecutive qualifying usable ticks and/or that duration since the first one.
  A tick in the band resets the pending dwell. A gap neither counts toward it
  nor resets it.
- **Delta kinds** (`score_change`) emit `changed` when the value moves at least
  `delta` from the last observed value. A gap in between does not reset the
  base.
- **Coverage.** The first gap tick sets `gap_since`. When
  `at - gap_since >= coverage_grace_secs` (default 900), one `coverage_lost`
  event is emitted. The next usable tick emits one `coverage_restored`.
  Coverage events carry the current `state` but never change it.
- **Order.** A tick with `at` equal to `last_tick_at` is a `duplicate`, and one
  earlier than it is `out_of_order`. Both return the memory unchanged with no
  events, so replaying a log is idempotent.
- **Legacy rows.** `memoryFromLegacy(rule)` reads the old `last_value`
  snapshot. A value already on the wrong side starts the rule in `breached`
  without an event, which matches the old "still on the wrong side" rule.

## Events

`{ id, rule_id, kind, type, at, ... }`, where `type` is one of `breached`,
`cleared`, `changed`, `coverage_lost` or `coverage_restored`. The id is
`ast:<rule_id>:<type>:<at>`. It is deterministic so #228 can deduplicate a
replayed tick.

## Out of scope here

`approval_change` and `protocol_event` (set and event kinds stay in
`alerts.js`), delivery cooldown and quiet periods (#228), and the environment
flag that holds coverage events in shadow logging (adapter).
