# Alert delivery planning (#228)

Module: `worker/lib/alert-delivery.js`. Tests: `test/alert-delivery.mjs`,
which uses a fake clock, an in-memory ledger and a fake sender. Contract
version `1.0.0`.

**Status: decisions and dispatcher.** Preferences are stored in `alert_preferences`
(migration 0060), validated by `worker/lib/alert-preferences.js` and served at
`GET/PUT /api/v1/alerts/preferences` (`worker/handlers/account-risk-v1.js`, behind
`ACCOUNT_RISK_API_ENABLED`). An unknown time zone is refused at save time, so the
delivery-time UTC fallback is not reached through that store. Cron wiring that
reads the stored preferences, the events route and the preferences screen are not
part of this slice.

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
`deferred`, `deduplicated`, `suppressed`. The 0011 CHECK values are a
subset and the 0040 CHECK values are exactly this list; the test reads both.

Reasons: `quiet_period`, `rate_limited`, `no_verified_channel`,
`send_error`, `max_attempts`, `outcome_unknown`, `already_delivered`,
`digest`, `digest_overflow`, `grouped`.

Every non-sent outcome is a row with a status and a reason. Nothing is
silent. `userStatusView(status, reason)` gives the tone, label and
human-readable reason for the user and operator lists. `sent` is success, and
an unknown status throws. The dashboard's "Recent triggers" list
(`window.DefiAlertDeliveryView` in `assets/js/dashboard-alerts.js`) uses the
same labels, tones and reason texts, is tested against both CHECK lists, and
builds its summary from the stored `{ kind, reason }`, never the raw snapshot.
`GET /api/alerts/deliveries` returns the `reason` column for it.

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
`digest_max_items: null` is one digest with every item. With
`digest_overflow: true` and a numeric cap, the channel still gets one message:
the oldest `digest_max_items` items in full and
`overflow: { count, first_at, last_at, by_subject, event_ids }` for the rest.
Those overflow rows are in the same message's `delivery_ids` and are recorded
with `reason: digest_overflow`.
Queued rows with the same subject and channel inside `group_window_ms`
(default 10 minutes, provisional) are **one message**.

Quiet periods are `{ timezone, quiet_start, quiet_end, days?, bypass_severity?,
channels?: { id: { quiet: false } | {quiet_start, quiet_end, days} } }`. A
window may cross midnight. Windows are found from the zone data, not offset
arithmetic:

- A window **opens** when the local clock first reaches `quiet_start` on an
  allowed day. A start inside a skipped hour (spring forward) opens at the
  first minute after the jump: New York 02:30 on 2026-03-08 opens at 03:00 EDT.
- It **closes** when the clock first reaches `quiet_end` after opening. An end
  inside a repeated hour (fall back) closes at the first pass, and the repeat
  is not quiet again: New York 22:00–01:30 on 2026-11-01 closes at 01:30 EDT
  (05:30Z), and 01:00–01:29 EST is not quiet. Before #228's DST follow-up the
  repeat was quiet again (06:00–06:30Z), with a second `until`.
- A window that opened in the first pass of a repeated hour stays open through
  the second pass: Europe/London 01:30–07:00 on 2026-10-25 opens at 01:30 BST
  (00:30Z) and closes at 07:00 GMT; before, 01:00–01:29 GMT was not quiet and
  `until` was 01:00Z.
- With no offset change in the 26 hours before `at`, the wall clock alone
  decides (the common case, no minute walk).

An unknown zone falls back to UTC and returns `tz_fallback: true`.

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
