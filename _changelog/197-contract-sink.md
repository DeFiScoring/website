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
- Off by default: ingestion is disabled and no source names the sink. Backfill
  still writes to the staging table.
