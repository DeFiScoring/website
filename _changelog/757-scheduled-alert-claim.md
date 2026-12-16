## Unreleased — Scheduled alerts need a claim; duplicate evidence is revalidated; disabled jobs (#757, #755, #753)

- The cron alert scanner sends nothing without a durable claim. Each
  channel's delivery row is inserted in `sending` under a key derived from
  (rule, channel, cooldown anchor), so overlapping ticks and retries cannot send
  twice. If the claim fails or is held, the channel is deferred: no send, and
  the cooldown does not start. A timeout after a claim is recorded as outcome
  unknown and is never retried blindly. A receiver's error response is
  recorded as `failed`.
- The evidence store no longer treats a manifest row as proof. A duplicate
  write checks the R2 object, using R2's stored SHA-256 when it is available.
  After a restore, a missing object is withheld as `manifest_object_missing` and
  altered bytes as `manifest_object_mismatch`, with nothing written. An expired
  object is still never recreated.
- Job lag has a `disabled` state, set through the optional `DISABLED_JOBS`
  variable (`job=reason;…`, unset by default). It is distinct from `stalled`, and
  due work and its age are still reported. `slotLedger` lists the expected UTC
  slots: a dropped run stays due, and a duplicate fills only its own slot.
