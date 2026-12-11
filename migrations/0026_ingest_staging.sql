-- 0026_ingest_staging.sql — asset ingestion staging table (#144).
--
-- The ingestion scheduler (worker/handlers/ingest.js) and backfill (#145)
-- write here until the observation tables owned by #111 / #110 exist.
-- Append-only: a row is never updated. The UNIQUE key includes the value, so:
--   - a replayed page or provider retry is a no-op (INSERT OR IGNORE);
--   - a restated value for the same source, subject, quantity and observation
--     time is a new revision row with its own ingested_at, never an
--     overwrite. Consumers pick a revision by the #111 policy.
-- value_key is value, or '' for a row without a value (UNIQUE treats NULLs
-- as distinct, which would let unavailable rows duplicate).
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
  value_key      TEXT NOT NULL DEFAULT '',      -- COALESCE(value, '') for the UNIQUE key
  unit           TEXT,
  status         TEXT NOT NULL,                 -- #119 data-status word
  observed_at    INTEGER NOT NULL,              -- source time (ms)
  ingested_at    INTEGER NOT NULL,              -- our time (ms)
  run_id         INTEGER,                       -- job_runs.id
  locator        TEXT,                          -- safeLocator() of the request; never a credential
  UNIQUE (source_id, subject_id, quantity, observed_at, value_key)
);

CREATE INDEX IF NOT EXISTS idx_ingest_staging_latest
  ON ingest_staging (source_id, subject_id, quantity, observed_at DESC);
