## Unreleased — Live ingestion can write through the idempotency contract (#197)

- New `contract` sink for the ingestion scheduler
  (`worker/lib/ingest-contract-sink.js`). A source that names it stores each
  page through `applyBatch()` in the append-only `observations` table.
  - A page read again stores nothing new.
  - A restated value becomes a second revision and the first is kept.
  - A malformed record, or a row without an evidence envelope, becomes a dead
    letter. The run then reads `partial`, and the last complete as-of does not
    move.
- The write lint in `test/ingest-contract.mjs` now covers `ingest_staging`.
- Off by default: ingestion is disabled and no source names the sink.
- A backfill plan can name the same sink. After a chain reorganisation the
  replaced rows are kept and marked orphaned, and a backfill with a record it
  could not store ends as `completed_with_gaps`. The default is still the
  staging table.
- A chain that returns to a block it had left has that block current again. A
  replacement block with no observations still retires the old rows. Live
  ingestion checks for replaced blocks too, not only backfill.
- A value restated back to an earlier one (5, 6, 5) is stored as a third
  revision. It used to be taken for a replay, which left 6 current.
- A row that names a source other than its own is a dead letter
  (`source_mismatch`).
