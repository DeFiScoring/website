## Unreleased — Intel cost limits, retention and emergency shutdown (#1074, INT-006)

- New, internal only: `tools/intel/contracts/limits.v1.json` sets proposed usage-unit limits for the Local AI Engineering Intelligence system. It covers per-identity and global request and byte quotas, eight retention classes, queue backpressure thresholds, the `INTEL_INGEST_STATE` kill switch and budget-alert thresholds. It authorizes no spending: `spending.authorized` must be `false` and no budget figure is stored.
- `tools/intel/lib/limits.mjs` makes these decisions:
  - Quota admission never over-admits, and refuses when its store fails.
  - Records of an unknown class or age are reported, never deleted.
  - Unknown queue state defers new submissions.
  - The kill switch reads any malformed value as `stopped`, and revocations keep working while it is stopped.
  - Recovery must pass through `drain`, with a named approver at each step back up.
- Nothing is deployed or provisioned, and nothing calls the module yet.
- Quota counters have a shared D1 store, and `/ingest` applies queue backpressure from the queue's own metrics before the quota. Refusals carry `Retry-After`.
- Retention runs: the processor removes quarantined batches after 14 days, unless admitted evidence was made from them or a legal hold names them. It records the reason first. It also clears used request ids, quota entries and receipts. The ingest Worker counts its quota in the bucket, because it has no database.
- Upkeep cannot be stopped by a junk object: each step fails on its own, unreadable records are reported and removed, and the walk always moves on. A batch with a receipt or open work is kept past its time, and one that was never processed is queued again instead of removed. Reconcile looks again before it calls an object missing.
- The runbook has exact steps for the emergency stop.
