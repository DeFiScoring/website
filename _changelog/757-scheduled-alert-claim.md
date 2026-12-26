## Unreleased — Scheduled alerts need a claim and run under a D1 budget; duplicate evidence is revalidated; disabled jobs; inclusive freshness budget; recovery fence (#757, #755, #753, #759)

- The cron alert scanner sends nothing without a durable claim. Each
  channel's delivery row is inserted in `sending` under a key derived from
  (rule, channel, cooldown anchor), so overlapping ticks and retries cannot send
  twice. If the claim fails or is held, the channel is deferred: no send, and
  the cooldown does not start. A timeout after a claim is recorded as outcome
  unknown and is never retried blindly. A receiver's error response is
  recorded as `failed`. A deferred rule keeps its reference, so the event fires
  on the next tick instead of being lost.
- The alert scan can run under an explicit D1 call budget (`d1Budget`, or the
  optional `ALERT_SCAN_D1_BUDGET` variable; unset means unbounded). Pages are
  sized to the remaining allowance, the checkpoint write is reserved, and the
  tick reports the oldest waiting age. A 1,099-rule burst is fully covered
  across ticks, with no double send.
- The alert scan no longer checks or sends the wallet rules of a suspended
  account. They run again when the suspension ends.
- Editing a wallet alert rule now applies the checks of a new one. A price rule
  without a usable token, chain or threshold is refused, and so is an empty or
  malformed channel list, which could answer 500. A rule on an unlinked wallet
  cannot be switched on until the wallet is linked again.
- The evidence store no longer treats a manifest row as proof. A duplicate
  write checks the R2 object, using R2's stored SHA-256 when it is available.
  After a restore, a missing object is withheld as `manifest_object_missing` and
  altered bytes as `manifest_object_mismatch`, with nothing written. An expired
  object is still never recreated.
- Job lag has a `disabled` state, set through the optional `DISABLED_JOBS`
  variable (`job=reason;…`, unset by default). It is distinct from `stalled`, and
  due work and its age are still reported. `slotLedger` lists the expected UTC
  slots: a dropped run stays due, and a duplicate fills only its own slot.
- Freshness budgets are inclusive (owner decision on #759): a value exactly at
  `stale_after` is fresh. `FRESHNESS_REGISTRY_VERSION` is now 2, with a new pinned
  boundary table. The withhold limit is unchanged.
- A recovery fence for D1 restores (#755), fixture-only. Write authority lives
  in a control record outside D1, and recovery runs quiesce → drain → rotate →
  reconcile → reopen. Paused writers, stale leases, queued work, delayed
  callbacks and cache entries are fenced by generation. A row a stale writer
  slips in is stamped and quarantined. Reopening needs approval evidence that
  names the reconciliation digest. The drill was run twice locally; the record
  is in `docs/rehearsals/`.
- If a scheduled scan was stopped in the middle of a send, that alert rule never
  fired again on that channel. The scan now gives up only that one message
  after 10 minutes, without sending it again, and later alerts go out.
- Staff can record whether an unconfirmed alert arrived, with a reason, on the
  admin page. It can no longer be sent again blindly, and "Recent triggers"
  says that delivery was not confirmed.
- Quiet hours now hold wallet alerts too, as the alerts page says. They go out
  together when the quiet hours end, each with its own time. Nothing changes
  for an account that has set none. If the quiet hours
  are made longer while alerts wait, they wait for the new end.
- An operator's resend goes only to a verified channel of a member who is not
  suspended, and not for an alert that is still held. It writes the alert again
  from its stored figures instead of "(no body)", and a refusal by the mail or
  Telegram service is recorded as failed, no longer as sent.
- The hourly limit per channel counts messages, not alerts. After a digest of
  20 alerts, the next alert was dropped.
- An asset alert says when a figure was restated or an earlier one was put back,
  so that it does not read as a market move. A figure that no longer applies is
  not called "back inside your limit".
- Removing a channel no longer blocks saving quiet hours or pausing a rule that
  named it. A rule whose limit is not a number is refused, because it could
  never fire. Many approvals at once still fit in one Telegram message.
- The wallet alert scan no longer loses these alerts. If one chain could not be
  read, its positions were hidden for up to six hours; it is now read again on
  the next tick, and a healthy figure from the other chains is not taken for
  the whole. When a tick could not afford every live read, the same wallets
  went unread each time; the next tick now starts with them, and the job
  reports how many it could not read. A limit crossed, or an approval given,
  during a rule's cooldown is sent when the cooldown ends. Two rules on one
  wallet, also of different members, each report the same new approval. An
  event that reached only one of two channels no longer blocks the next event
  on that channel.
