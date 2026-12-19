-- PROPOSED, not a migration (#230). Stored look-through runs for
-- worker/lib/portfolio-store-d1.js (saveLookthroughRun, loadLookthroughRun,
-- recomputeLookthroughRun). Applies after migrations/0041_portfolios.sql;
-- the migration slot is requested from session 03 on #200. Additive only.
-- (0041 holds the tables first proposed in this file by #624.)
-- ---------------------------------------------------------------------------
-- A run is keyed by portfolio, look-through id and as-of, so saving the same
-- computation twice writes nothing more. It keeps the inputs it was computed
-- from (positions with holder references hashed, registry version, price
-- snapshot id, depth), so it can be recomputed and compared. Values are TEXT
-- decimal strings; NULL means no value, never zero. Deleting the portfolio
-- (or its user) removes its runs and exposures (CASCADE).
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS portfolio_lookthrough_runs (
  id                    TEXT PRIMARY KEY,                 -- lkr_… (derived from portfolio, lookthrough_id, as_of)
  portfolio_id          TEXT NOT NULL REFERENCES portfolios(id) ON DELETE CASCADE,
  lookthrough_id        TEXT NOT NULL,                    -- lkt_… from lookthrough.js
  contract_version      TEXT NOT NULL,
  as_of                 TEXT NOT NULL,                    -- ISO-8601 UTC
  registry_version      TEXT,
  price_snapshot_id     TEXT,
  max_depth             INTEGER NOT NULL,
  positions_sha256      TEXT NOT NULL,
  input_positions_json  TEXT NOT NULL,                    -- the rows lookThrough() read; holder_ref hashed, no raw_ref or label
  edges_json            TEXT NOT NULL,
  guards_json           TEXT NOT NULL,
  duplicates_json       TEXT NOT NULL,
  totals_json           TEXT NOT NULL,
  created_at            INTEGER NOT NULL,
  UNIQUE (portfolio_id, lookthrough_id, as_of)
);
CREATE INDEX IF NOT EXISTS idx_portfolio_lookthrough_runs_portfolio ON portfolio_lookthrough_runs (portfolio_id, as_of);

CREATE TABLE IF NOT EXISTS portfolio_exposures (
  run_id         TEXT NOT NULL REFERENCES portfolio_lookthrough_runs(id) ON DELETE CASCADE,
  leg_index      INTEGER NOT NULL,                        -- order of legs in the run (canonical)
  position_id    TEXT NOT NULL,
  source_id      TEXT NOT NULL,
  chain          TEXT,
  path           TEXT NOT NULL,                           -- canonical ids joined by '>'; 'opaque' / 'unresolved' markers kept
  underlying_id  TEXT,
  direct         INTEGER NOT NULL CHECK (direct IN (0, 1)),
  value          TEXT,                                    -- decimal string; NULL = no value
  status         TEXT NOT NULL,
  reason         TEXT,
  bridges_json   TEXT NOT NULL,
  lineage_json   TEXT NOT NULL,
  extra_json     TEXT,                                    -- lending, oracle_feeds when present
  PRIMARY KEY (run_id, leg_index)
);
CREATE INDEX IF NOT EXISTS idx_portfolio_exposures_underlying ON portfolio_exposures (run_id, underlying_id);
