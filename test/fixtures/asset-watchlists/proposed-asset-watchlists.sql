-- PROPOSED schema for #226 (asset watchlists, separate from watched wallets).
-- Not a migration: no slot has been allocated. The #200 integrator (S03)
-- assigns the slot; until then test/asset-watchlist-store-d1.mjs applies this
-- file on top of every landed migration in the node:sqlite D1 shim.
-- Contract: docs/data-contracts/asset-watchlist-store.md v1.0.0.
--
-- Additive only. Nothing here reads or changes the legacy wallet-keyed
-- `watchlists` table (0002) or `watched_wallets` (0012). Account deletion
-- removes every row through the users(id) cascade.

CREATE TABLE IF NOT EXISTS asset_watchlists (
  id          TEXT PRIMARY KEY,                      -- awl_<26 base32>
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name        TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  UNIQUE (user_id, name)
);
CREATE INDEX IF NOT EXISTS idx_asset_watchlists_user ON asset_watchlists (user_id, created_at);

-- One row per (list, asset). asset_id is the canonical economic-asset id
-- (ast_…); tickers, slugs and contract strings are never stored.
CREATE TABLE IF NOT EXISTS asset_watchlist_items (
  list_id            TEXT NOT NULL REFERENCES asset_watchlists(id) ON DELETE CASCADE,
  asset_id           TEXT NOT NULL CHECK (asset_id GLOB 'ast_*'),
  note               TEXT CHECK (note IS NULL OR length(note) <= 500),
  added_at           INTEGER NOT NULL,
  added_snapshot_id  TEXT,                            -- snapshot current when added: "change since added"
  PRIMARY KEY (list_id, asset_id)
);
CREATE INDEX IF NOT EXISTS idx_asset_watchlist_items_asset ON asset_watchlist_items (asset_id);

-- "Change since last visit": the page records a visit and reads the previous one.
CREATE TABLE IF NOT EXISTS asset_watchlist_visits (
  user_id            TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  last_visit_at      INTEGER NOT NULL,
  previous_visit_at  INTEGER
);
