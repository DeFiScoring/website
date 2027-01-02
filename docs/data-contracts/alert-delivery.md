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
`webhook_not_in_plan`,
`send_error`, `max_attempts`, `outcome_unknown`, `already_delivered`,
`digest`, `digest_overflow`, `grouped`, `expired` (found too late to send),
`recipient_removed` (held, and the rule stopped naming the channel meanwhile),
`confirmed_delivered`, `confirmed_not_delivered`.

### A send with no known outcome (#757)

A timeout, a lost response or a stopped worker leaves the row in `sending` with
reason `outcome_unknown`. The message may have arrived, so nothing sends it
again. The rule's cooldown starts, so later events still fire. For a stopped
worker this happens on the first scan after the lease (`sending_lease_ms`, 10
minutes).

`POST /api/admin/alerts/deliveries/{id}/reconcile` with
`{ "outcome": "delivered" | "not_delivered", "reason": "…" }` records what
happened. It needs `alerts.replay` and sends nothing. The row becomes `sent` or
`failed`; `delivered_at` stays empty, because the time is not known. The audit
row `alert.reconcile` holds who did it, why, and the `event_id` of the original
event. Refusals: `outcome_already_known`, `still_sending`, `version_conflict`
(409), `outcome_invalid`, `reason_required` (400). Replay answers 409
`outcome_unknown` until the outcome is recorded.

**Alerts on assets, watchlists and portfolios** use the same two routes.
`GET /api/admin/alerts/deliveries?source=subject` lists them, with
`can_reconcile` and `can_replay: false`; the reconcile route takes their ids.
An uncertain send of theirs is `sending` until the next scan after the lease,
then `failed` with reason `outcome_unknown`. Both can be reconciled.

A digest or group is one message for several alerts. It arrived for all of
them or none, so all are settled together, with one audit row that says how
many (`alerts`). This holds for wallet alerts too.

Without migration 0071 the list answers 503 `subject_alerts_not_installed`.

Every non-sent outcome is a row with a status and a reason. Nothing is
silent. `userStatusView(status, reason)` gives the tone, label and
human-readable reason for the user and operator lists. `sent` is success, and
an unknown status throws. The dashboard's "Recent triggers" list
(`window.DefiAlertDeliveryView` in `assets/js/dashboard-alerts.js`) uses the
same labels, tones and reason texts, is tested against both CHECK lists, and
builds its summary from the stored `{ kind, snapshot }` in words ("Health factor
was 1.25, below 1.3"). It never shows the raw snapshot or a raw code.
`GET /api/alerts/deliveries` returns the `reason` column for it.

## Planning: `plan({ events, channels, prefs, rows, now, policy })`

For each event and each confirmed channel (`verified: true`):

1. If the row exists, record a duplicate and do nothing else.
2. If quiet hours are in effect and the severity is below `bypass_severity`,
   the row is `deferred` with `until` set to the window end in the user's zone.
3. If the channel is over its rate ceiling (default 20 per hour), the row is
   `suppressed: rate_limited`.
4. Otherwise the row is `queued`.

A webhook that the plan does not include (`in_plan: false`) gets a `suppressed:
webhook_not_in_plan` row instead.

With no confirmed channel, the event gets one `suppressed:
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
  it becomes `failed: max_attempts`. A retried group or digest is one message
  again, with the same message id and idempotency key.
- If `finish` throws after a successful send, the rows stay `sending`.
  `reconcile` later records them as `failed: outcome_unknown` once
  `sending_lease_ms` has passed. **They are never resent automatically**;
  operator replay is the way to resend.

## The scheduled scanner's claim (#757)

The live cron path (`worker/handlers/cron.js`, `scanAlertRules` →
`dispatchRule`) does not yet go through `dispatch` above. It enforces the same
rule (no send without a claim) using its own claim row:

- Before each channel's network call it inserts an `alert_deliveries` row in
  `sending`, with `claimed_at` and `event_id = <rule>:<cooldown anchor>`. The
  primary key is `claimKey(rule, channel, approvals)`: `alc_` + sha256 of (rule
  id, channel id, the `last_fired_at` and the `last_value` the tick read, and for
  `approval_change` the approvals the alert is about). Overlapping ticks and
  retries compute the same key, so only one INSERT can win.
- When the insert fails, or the key is held by a claim in `sending`, that
  channel is **deferred**. Nothing is sent, and the rule's `last_fired_at`
  (its cooldown) does not advance, so the rule stays due. Other channels and
  other rules carry on.
- When the key is held by a finished claim (`sent` or `failed`), the event
  already has its outcome on that channel. Nothing is resent, and the claim is
  not a deferral.
- The claim's INSERT asks again whether the alert may be sent: the rule is on
  and names this kind, the channel is confirmed, and the account has its plan
  and is not suspended. If not, nothing is sent and the rule stays due.
- When nobody has the alert and the only answer was "not now" (HTTP 429 or 503,
  or no access to the mail provider), the rule stays due and the next tick tries
  again. Each try keeps its own `failed` row. After 12 tries it is given up.
- A transport result with an HTTP status, a provider error or a pre-send
  refusal is a **known** outcome, recorded as `sent` or `failed`. A gateway
  that got no answer in time (502, 504, 520, 522, 524), a timeout,
  reset or thrown send after the claim is **outcome unknown**: the row stays in
  `sending` with `error_message = outcome_unknown:…`, and its key prevents an
  automatic resend. A failed completion write also leaves the row in
  `sending`; the owner's list shows it as `outcome_unknown` after the lease.
- A fired rule that is deferred keeps its previous `last_value` reference,
  so the next tick sees the same change and fires again; the event is not
  lost. After a recovery the reference is different, so a later event is not
  taken for the one already claimed.
- **Approvals are read once**, behind a block cursor per wallet and chain. The
  first `approval_change` rule of a wallet reads them, and every other one in the
  same tick uses that reading. The cursors advance only after the last rule of
  the tick, and not when a rule about that wallet was deferred or failed, so the
  next tick reads the same blocks again. What a rule has already reported is then
  recognised (`told` in its `last_value`) and not sent again. Of several events
  for one token and spender in the blocks read, only the last one counts: an
  approval that is granted and revoked between two ticks is not reported. An
  answer of the explorer that is full (1,000 events) moves the cursor only to the
  last block it holds in full. An approval found during the cooldown waits in the
  rule's `last_value` (`waiting`, the newest 100, and `dropped`, how many more
  there were) and is sent when the cooldown is over, unless it has been revoked
  by then. A tick that stops early does not move the cursor
  of a wallet that has a rule which did not get its turn.
- A rule that fires while none of its channels is confirmed gets one
  `suppressed: no_verified_channel` row, and its reference and cooldown advance
  as if it had been sent. When a channel of one of its kinds is confirmed,
  `worker/lib/channel-code.js` sets that rule back to where it was before the
  event, once. The next tick then sends what still holds. For `approval_change`
  only the cooldown ends, because they are read once: the approvals in the log
  stay there as not sent. A tick that read the rule before the
  confirmation does not write over it.
- An event during a rule's cooldown is not sent, and the reference does not
  move: a limit still crossed when the cooldown ends is sent then.
- A health factor read while one chain failed is `partial`. It can prove that a
  "below" limit is crossed. It never counts as healthy, never moves the
  reference, and the list of positions found is not cached.
- Webhooks get 20 seconds of a tick per account and host, and 60 seconds per
  account. One account cannot use up the share of another.
- Live reads have an allowance per tick (`ALERT_LIVE_BUDGET`). The next tick
  starts at the first rule that was refused one, and `live_read_refused`
  counts them.
- The rules of a suspended account are not read, and its channels are not
  either, so an account suspended in the middle of a tick receives nothing.
  `waiting` does not count them. They are checked again when the suspension
  ends.
- The same goes for the rules of an account without a paid plan now
  (`onPlanSql` in `worker/lib/tiers.js`, which gives the same answer as
  `getSubscription`). Its rules and channels are kept and go on when there is a
  plan again. A webhook needs Plus: below it the channel gets a `suppressed:
  webhook_not_in_plan` row and no request. A rule that reached nobody because of
  that is set back in the same way when another of its channels is confirmed.
- **Endpoints that answer late.** The channels of one rule are sent to side by
  side, five at a time, and a webhook has 5 seconds to answer. An endpoint that
  did not, or that has taken 20 seconds of the tick in all, gets nothing more in
  that tick. A rule that reached nobody else is deferred, so the next tick tries
  it. When another channel has the alert, the endpoint gets a `failed:
  endpoint_slow` row instead and the cooldown starts. Otherwise that channel
  would get the alert again whenever the reading moves around the limit, or
  never again while its claim stands. An `approval_change` event is always
  recorded as `failed: endpoint_slow`.
- **Time.** A tick ends after 4 minutes, before the next one starts, and reports
  `capped` with `stopped_on: "time"`. The next one goes on from the cursor.
- **Chain reads.** Each one has 8 seconds. One that takes longer counts as not
  read. A tick makes about 30 (`makeBudget`). When they do not last
  for every wallet, the rules left over keep their last reading, and the next
  tick begins with the first of them, so that the wallets take turns. With many
  wallets a reading is then older than five minutes. The other rules are checked
  in every tick.
- **Quiet hours** (`worker/lib/held-alerts.js`, #228). An alert that fires in
  the user's quiet hours on a channel is recorded as `deferred` with reason
  `quiet_period` and `until_at`, and the cooldown starts. The first scan after
  `until_at` sends one message for each channel (`event: "alert.digest"` for
  webhooks), listing each alert with its own time.
  - The user's `bypass_severity` and the settings of a channel apply. A wallet
    rule is `critical` for `liquidation_risk` and `warning` for the others,
    unless its `severity` setting is one of those.
  - The quiet hours are read again before sending. If they were made longer
    meanwhile, held alerts wait for the new end: wallet alerts for at most two
    days after they fired, then `expired`. Alerts on assets and watchlists wait
    in the same way, without that limit.
  - Held alerts go out at the end recorded when they were held. Turning quiet
    hours off does not release them earlier.
  - Before sending, the account, the channel and the rule's channels are read
    again: `recipient_removed`. After 24 more hours: `expired`.
  - A failed read of the preferences sends the alert.
- **D1 call budget.** `scanAlertRules(env, ctx, { d1Budget })`, or the
  optional `ALERT_SCAN_D1_BUDGET` variable (unset = unbounded, as before),
  meters every D1 call in the tick. Each page is sized to the allowance left
  after a reserve for the checkpoint write and the waiting-age read. A rule
  starts only if there is room for it, its wallet state and one channel. A
  further channel that cannot be afforded is deferred, unclaimed. The tick
  reports `d1_calls`, `d1_budget`, `stopped_on: "d1_budget"` and `waiting`
  (`{ not_evaluated_this_tick, oldest_waiting_ms }`, from `updated_at`).
  Under a budget of 600 calls, a 1,099-rule burst stays within budget on every
  tick. Every rule fires exactly once within the bound, and the cursor carries
  the rest from tick to tick.
- Not built yet: the reconciliation with #706, and
  the UI states. `test/alert-claim-cron.mjs` covers the rest through the real
  entry point.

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
