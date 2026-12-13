-- PROPOSAL, NOT A MIGRATION. Slot to be allocated by session 03 on #200.
-- Tables for worker/lib/portfolio-store-d1.js (#229). test/portfolio-store-d1.mjs
-- applies this after every file in migrations/; once a slot is ruled it moves
-- to migrations/NNNN_portfolios.sql unchanged. Additive only.
-- ---------------------------------------------------------------------------
-- Deleting a portfolio removes its sources, positions and runs (CASCADE).
-- Deleting the user removes their portfolios. Quantities are TEXT decimal
-- strings, stored byte for byte as imported; there is no REAL column.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS portfolios (
  id             TEXT PRIMARY KEY,                        -- prt_…
  user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name           TEXT NOT NULL,
  base_currency  TEXT NOT NULL DEFAULT 'USD',
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_portfolios_user ON portfolios (user_id, created_at);

CREATE TABLE IF NOT EXISTS portfolio_sources (
  id            TEXT PRIMARY KEY,                         -- src_…
  portfolio_id  TEXT NOT NULL REFERENCES portfolios(id) ON DELETE CASCADE,
  type          TEXT NOT NULL CHECK (type IN ('address', 'wallet_ref', 'file')),
  ref           TEXT NOT NULL,                            -- address, wallet id, or file name
  label         TEXT,
  created_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_portfolio_sources_portfolio ON portfolio_sources (portfolio_id);

-- A file import is previewed first (status preview, nothing in
-- portfolio_positions) and written only when the user confirms it.
CREATE TABLE IF NOT EXISTS portfolio_import_runs (
  id            TEXT PRIMARY KEY,                         -- run_…
  portfolio_id  TEXT NOT NULL REFERENCES portfolios(id) ON DELETE CASCADE,
  source_id     TEXT NOT NULL REFERENCES portfolio_sources(id) ON DELETE CASCADE,
  status        TEXT NOT NULL CHECK (status IN ('preview', 'confirmed', 'discarded')),
  file_sha256   TEXT,
  preview_json  TEXT NOT NULL,                            -- validateImport() output
  result_json   TEXT,                                     -- what confirm wrote
  created_at    INTEGER NOT NULL,
  confirmed_at  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_portfolio_runs_portfolio ON portfolio_import_runs (portfolio_id, created_at);

CREATE TABLE IF NOT EXISTS portfolio_positions (
  position_id      TEXT PRIMARY KEY,                      -- pos_… (deterministic per source, row, raw ref)
  portfolio_id     TEXT NOT NULL REFERENCES portfolios(id) ON DELETE CASCADE,
  source_id        TEXT NOT NULL REFERENCES portfolio_sources(id) ON DELETE CASCADE,
  run_id           TEXT NOT NULL,
  holder_ref       TEXT,
  chain            TEXT,
  asset_id         TEXT,                                  -- NULL: unknown asset, kept
  raw_ref          TEXT NOT NULL,
  quantity         TEXT NOT NULL,
  read             TEXT NOT NULL DEFAULT 'ok' CHECK (read IN ('ok', 'failed')),
  label            TEXT,
  as_of            TEXT,
  provenance_json  TEXT NOT NULL,
  created_at       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_portfolio_positions_portfolio ON portfolio_positions (portfolio_id);
CREATE INDEX IF NOT EXISTS idx_portfolio_positions_source ON portfolio_positions (source_id);
