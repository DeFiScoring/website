-- 0066: stored look-through runs (#230) and scenario runs (#231).
-- Slot claimed by DFS-20261223-S07 on #200 (issuecomment-7997637926), first
-- free after 0064.
--
-- A look-through run keeps the inputs it was computed from: positions (holder
-- references hashed, no raw reference or label), the relationship nodes it
-- reached, the price snapshot id, the currency and the depth. It can be
-- recomputed and compared. Values are TEXT decimal strings; NULL means no
-- value, never zero.
-- A scenario run is a what-if under listed assumptions, not a forecast.
-- Templates are versioned in code (worker/lib/scenarios.js), so a stored run
-- carries every assumption it used and needs no template table to be read.
-- Contract: docs/data-contracts/portfolio-risk-v1.md.
--
-- Additive only. Deleting a portfolio or its user removes the rows (cascade);
-- worker/lib/account-delete.js and account-export.js list the tables as well.
-- Rollback: leave PORTFOLIO_RISK_API_ENABLED unset.

CREATE TABLE IF NOT EXISTS portfolio_lookthrough_runs (
  id                    TEXT PRIMARY KEY,                 -- lkr_…, derived from portfolio, lookthrough_id, as_of, currency and graph
  portfolio_id          TEXT NOT NULL REFERENCES portfolios(id) ON DELETE CASCADE,
  lookthrough_id        TEXT NOT NULL,                    -- lkt_… from lookthrough.js
  contract_version      TEXT NOT NULL,
  as_of                 TEXT NOT NULL,                    -- ISO-8601 UTC with milliseconds, so text order is time order
  registry_version      TEXT,
  price_snapshot_id     TEXT,
  currency              TEXT NOT NULL CHECK (length(currency) = 3 AND currency NOT GLOB '*[^A-Z]*'),  -- of every value in the run
  max_depth             INTEGER NOT NULL,
  positions_sha256      TEXT NOT NULL,
  input_positions_json  TEXT NOT NULL,                    -- the rows lookThrough() read; holder_ref hashed, no raw_ref or label
  graph_json            TEXT NOT NULL,                    -- the relationship nodes the run reached, as known at as_of
  edges_json            TEXT NOT NULL,
  guards_json           TEXT NOT NULL,
  duplicates_json       TEXT NOT NULL,
  totals_json           TEXT NOT NULL,
  created_at            INTEGER NOT NULL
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

CREATE TABLE IF NOT EXISTS scenario_runs (
  id                   TEXT NOT NULL,                    -- scn_…, derived from the inputs
  user_id              TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  portfolio_id         TEXT NOT NULL REFERENCES portfolios(id) ON DELETE CASCADE,
  lookthrough_run_id   TEXT NOT NULL REFERENCES portfolio_lookthrough_runs(id) ON DELETE CASCADE,
  contract_version     TEXT NOT NULL,
  run_json             TEXT NOT NULL CHECK (json_valid(run_json)),
  created_at           INTEGER NOT NULL,
  PRIMARY KEY (user_id, id)
);
CREATE INDEX IF NOT EXISTS idx_scenario_runs_portfolio ON scenario_runs (portfolio_id, created_at);
CREATE INDEX IF NOT EXISTS idx_scenario_runs_created ON scenario_runs (created_at);
