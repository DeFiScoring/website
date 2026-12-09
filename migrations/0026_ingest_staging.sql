-- 0026_ingest_staging.sql — asset ingestion staging table (#144).
--
-- The ingestion scheduler (worker/handlers/ingest.js) writes here until the
-- observation tables owned by #111 / #110 exist. Append-only: a row is never
-- updated. The UNIQUE key makes a replayed tick a no-op (INSERT OR IGNORE),
-- so the same source, subject, quantity and observation time are stored once.
-- A wallet scan never writes to this table.
--
-- Additive only. Rollback: stop the job (INGEST_ENABLED=0); rows can remain.
CREATE TABLE IF NOT EXISTS ingest_staging (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id      TEXT NOT NULL,
  partition_key  TEXT NOT NULL DEFAULT '',
  subject_id     TEXT NOT NULL,                 -- asset id, e.g. 'coingecko:ethereum' or 'eip155:1/erc20:0x…'
  quantity       TEXT NOT NULL,                 -- e.g. 'spot_price_usd', 'tvl_usd'
  value          TEXT,                          -- decimal string; NULL when status is not observed
  unit           TEXT,
  status         TEXT NOT NULL,                 -- #119 data-status word
  observed_at    INTEGER NOT NULL,              -- source time (ms)
  ingested_at    INTEGER NOT NULL,              -- our time (ms)
  run_id         INTEGER,                       -- job_runs.id
  locator        TEXT,                          -- safeLocator() of the request; never a credential
  UNIQUE (source_id, subject_id, quantity, observed_at)
);

CREATE INDEX IF NOT EXISTS idx_ingest_staging_latest
  ON ingest_staging (source_id, subject_id, quantity, observed_at DESC);
