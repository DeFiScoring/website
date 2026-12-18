-- 0060: asset watchlists (#226), subject alert rules (#227) and alert
-- delivery preferences (#228).
-- Slot claimed by DFS-20261218-S27 on #200 (issuecomment-7826567223), the
-- first free slot after 0057 (S10), 0058 (S14) and 0059 (S07).
--
-- Additive only. Nothing here reads or changes the legacy wallet-keyed
-- `watchlists` (0002), `watched_wallets` (0012), or the wallet `alert_rules`
-- (0007) and its evaluator memory `alert_rule_state` (0040). Account deletion
-- removes every row through the users(id) cascade; worker/lib/account-delete
-- and account-export list these tables explicitly as well.

-- ---------- #226 asset watchlists ----------
-- Promoted unchanged from #897's proposal
-- (test/fixtures/asset-watchlists/proposed-asset-watchlists.sql).
-- Contract: docs/data-contracts/asset-watchlist-store.md v1.0.0.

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

-- ---------- #227 subject alert rules ----------
-- The repository behind alertRulesService (worker/lib/alert-rules-v1.js),
-- worker/lib/alert-rules-store-d1.js. Rules on assets, asset watchlists and
-- portfolios; wallet rules stay in alert_rules (0007), listed read-only.
-- `version` is the If-Match value; every update is conditional on it.
-- The evaluator-memory columns (state … last_reason) hold what the #221
-- evaluator writes, as written: they have no declared type on purpose, so a
-- number stays a number and an ISO string stays a string.

CREATE TABLE IF NOT EXISTS subject_alert_rules (
  id                    TEXT PRIMARY KEY,              -- sar_<26 base32>
  user_id               TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- What the rule watches. Named target_*, not subject_*: an asset watchlist
  -- is a set of subjects, not a canonical subject type (worker/lib/subject.js),
  -- so it may not appear in a subject_type CHECK. The rule API keeps the
  -- field names subject_type / subject_id (alert-rules-v1.js); the repository
  -- maps them.
  target_type           TEXT NOT NULL CHECK (target_type IN ('asset','asset_watchlist','portfolio')),
  target_id             TEXT NOT NULL CHECK (length(target_id) BETWEEN 1 AND 128),
  metric                TEXT NOT NULL,
  metric_label          TEXT,
  unit                  TEXT,
  comparator            TEXT NOT NULL CHECK (comparator IN ('above','below')),
  trigger_level         REAL NOT NULL,
  clear_level           REAL NOT NULL,
  dwell_json            TEXT,                          -- { trigger_ticks?, trigger_secs?, clear_ticks?, clear_secs? } or NULL
  channels_json         TEXT NOT NULL DEFAULT '[]',    -- channel ids only, never addresses or secrets
  notify_coverage_loss  INTEGER NOT NULL DEFAULT 1 CHECK (notify_coverage_loss IN (0,1)),
  status                TEXT NOT NULL CHECK (status IN ('active','paused')),
  version               INTEGER NOT NULL CHECK (version >= 1),
  state                 TEXT NOT NULL DEFAULT 'armed' CHECK (state IN ('armed','breached','cleared')),
  coverage              TEXT NOT NULL DEFAULT 'ok' CHECK (coverage IN ('ok','gap','lost')),
  state_since,
  last_value,
  last_observed_at,
  last_tick_at,
  gap_since,
  last_reason,
  created_at            INTEGER NOT NULL,
  updated_at            INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_subject_alert_rules_user ON subject_alert_rules (user_id, created_at, id);
CREATE INDEX IF NOT EXISTS idx_subject_alert_rules_target ON subject_alert_rules (target_type, target_id) WHERE status = 'active';

-- ---------- #228 delivery preferences ----------
-- One row per user: quiet period, bypass severity and per-channel overrides,
-- in the shape quietState() reads (docs/data-contracts/alert-delivery.md).
-- Validated by worker/lib/alert-preferences.js before it is written; an
-- unknown time zone is refused at save time, so the delivery-time UTC
-- fallback is never reached through this table.

CREATE TABLE IF NOT EXISTS alert_preferences (
  user_id      TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  prefs_json   TEXT NOT NULL,
  version      INTEGER NOT NULL CHECK (version >= 1),
  updated_at   INTEGER NOT NULL
);
