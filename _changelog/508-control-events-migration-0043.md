## Unreleased — Control-event store: migration 0043 and an inert scheduled job (#508)

Nothing runs in production from this change alone.

- `migrations/0043_control_events.sql` creates the five control-event tables
  exactly as `CONTROL_EVENTS_SCHEMA` defines them. It is additive, in the slot
  reserved on #200.
- New `worker/lib/control-events-job.js`. It collects only when
  `CONTROL_EVENTS_ENABLED` is `"1"`, a valid deployment catalogue is supplied
  and the tables exist. Otherwise it skips with a named reason. A chain with no
  log source is recorded `not_monitored`.
- The `*/30` tick hook and the `JOB_CATALOG` entry are a patch for the
  entry-point owner:
  `docs/handoffs/2026-12-19/S06-508-control-events-schedule.patch`.
- `test/migrations-order.mjs` no longer uses slot 43 as its example of a
  missing file; it uses 9999.
- The scheduled job can now read through the chain reader (family
  `control_events`), opened only after its own checks pass. With the reader off
  it is skipped as `reader_off`. It stays off (`CONTROL_EVENTS_ENABLED`), and no
  deployment and no source is chosen.
- A run in which a source did not answer is recorded as `partial` or `failed`,
  no longer as `ok`. A source that refuses a block range as too large is asked
  for a smaller one.
- The `*/30` tick now runs the job as `control-events`. While
  `CONTROL_EVENTS_ENABLED` is unset each tick records one `skipped` run, reads
  no table and sends no request. The lag view and the weekly baseline list the
  job. The two schedule patches are no longer needed.
- The owner chose the first deployments: Aave V3 and Morpho on Ethereum, six
  contracts (`docs/decisions/control-event-deployments.json`). The collector now
  knows the events these contracts publish under names of their own, such as
  `ReservePaused` and `SetOwner`. It asks a node for the listed events only.
  Still off.
- The owner approved the source for control events on Ethereum: our own nodes
  only. It is the first approved row of the source record; every other row
  stays a proposal.
