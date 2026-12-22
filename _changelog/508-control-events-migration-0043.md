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
