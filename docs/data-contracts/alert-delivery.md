# Alert delivery planning (#228)

Module: `worker/lib/alert-delivery.js`. Tests: `test/alert-delivery.mjs`,
which uses a fake clock, an in-memory ledger and a fake sender. Contract
version `1.0.0`.

**Status: decisions and dispatcher only.** The migration (`alert_events`, the
new `alert_deliveries` columns and the unique key, `alert_preferences`), cron
wiring, the admin replay handler, `webhook.js` headers, the preferences and
events routes, and the dashboard are not part of this slice.

## Identity

- `event_id` is the #221 transition id (`ast:<rule>:<type>:<at>`).
- `delivery_id = dlv_` followed by the first 32 hex characters of
  `sha256(event_id ‖ channel_id)`. It is the row primary key, so
  `UNIQUE(event_id, channel_id)` holds by construction. An overlapping tick
  reuses the row and increments `duplicates` instead of sending.
- A message (one or more rows) has
  `msg_` + `sha256(sorted delivery ids)[0:32]`. Its `idempotency_key` is the
  event id for a single row, or the message id for a group or digest. Webhooks
  carry it as a header.

## Statuses and reasons

Statuses: `queued`, `sending`, `sent`, `retry_scheduled`, `failed`,
`deferred`, `deduplicated`, `suppressed`. The current CHECK values are a
subset, and the test reads them from migration 0011.

Reasons: `quiet_period`, `rate_limited`, `no_verified_channel`,
`send_error`, `max_attempts`, `outcome_unknown`, `already_delivered`,
`digest`, `grouped`.

Every non-sent outcome is a row with a status and a reason. Nothing is
silent. `userStatusView(status, reason)` gives the tone, label and
human-readable reason for the user and operator lists. `sent` is success, and
an unknown status throws.

## Planning: `plan({ events, channels, prefs, rows, now, policy })`

For each event and each verified channel:

1. If the row exists, record a duplicate and do nothing else.
2. If quiet hours are in effect and the severity is below `bypass_severity`,
   the row is `deferred` with `until` set to the window end in the user's zone.
3. If the channel is over its rate ceiling (default 20 per hour), the row is
   `suppressed: rate_limited`.
4. Otherwise the row is `queued`.

With no verified channel, the event gets one `suppressed:
no_verified_channel` row. Deferred rows whose `until` has passed go out as
**digests per channel**, each item keeping its original `occurred_at`. A digest
holds at most `digest_max_items` (default 50, provisional); a longer backlog is
split into several digests in `occurred_at` order, each marked
`digest_part: { index, of }`, each with its own message id and its own claim.
Queued rows with the same subject and channel inside `group_window_ms`
(default 10 minutes, provisional) are **one message**.

Quiet periods are `{ timezone, quiet_start, quiet_end, days?, bypass_severity?,
channels?: { id: { quiet: false } | {quiet_start, quiet_end, days} } }`. A
window may cross midnight. The end is found by walking minutes in the zone, so
DST changes are handled by the zone data. An unknown zone falls back to UTC and
returns `tz_fallback: true`.

## Dispatch: claim, send, finish (at most once)

`dispatch(messages, { ledger, sender, now, policy })`:

- `ledger.claim(ids, now)` is atomic: every row must be `queued` or a due
  `retry_scheduled`. If the claim fails, nothing is sent, which is how a
  concurrent dispatcher is stopped.
- On send success, `finish` sets `sent` with `delivered_at` and `attempt`.
- On send error, the row becomes `retry_scheduled` with
  `next_at = now + backoffMs(attempt)` (exponential from 1 minute, capped at 1
  hour, with ±20% jitter derived from the id). After `max_attempts` (default 4)
  it becomes `failed: max_attempts`.
- If `finish` throws after a successful send, the rows stay `sending`.
  `reconcile` later records them as `failed: outcome_unknown` once
  `sending_lease_ms` has passed. **They are never resent automatically**;
  operator replay is the way to resend.

## Replay: `replayMessage(original, event, now, render)`

A replay creates a new row with `replayed_from`. The original row is
unchanged. The message re-renders the original event through the caller's
formatter: content is required, never "(no body)". It sets
`x-defiscoring-event: alert.replayed` and an idempotency header, and marks
the webhook body (`event`, `replayed_from`), the subject (`Replay: …`) and the
text (`[Replay of an alert first sent …]`).

## Privacy

Rows and messages carry channel ids and kinds, never a destination or a
secret. A test asserts this.
