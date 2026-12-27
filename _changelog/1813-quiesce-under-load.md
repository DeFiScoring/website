## Unreleased — Recovery fence: closing for a restore cannot be starved (#1813, #755)

- `quiesce`, the step that stops new writers before a database restore, now
  changes the control record in one step. Before, it read the record and then
  tried to replace it, and gave up after eight lost attempts. On a busy record
  it could answer `contended` and leave publication open.
- It still refuses when the record cannot be read, and reports success only for
  a record that came back quiesced.
- `test/workerd-recovery-fence.mjs` no longer fails at random. New checks force
  the order that used to lose, on the Durable Object and the in-memory record.
- The control record is not bound in production, so nothing changes there.
