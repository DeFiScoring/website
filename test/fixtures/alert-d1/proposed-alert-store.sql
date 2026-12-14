-- PROPOSAL, NOT A MIGRATION. Slot to be allocated by session 03 on #200.
-- Tables for worker/lib/alert-store-d1.js (#221, #228). test/alert-store-d1.mjs
-- applies this after every file in migrations/; when a slot is ruled, this
-- file moves to migrations/NNNN_alert_store.sql unchanged.
-- ---------------------------------------------------------------------------
-- Additive except for one rebuild: alert_deliveries keeps every 0011 column
-- and row, and its status CHECK becomes a superset, so the current cron
-- writers (queued/sent/failed/suppressed) keep working unchanged. The rebuild
-- follows 0011's create/copy/drop/rename pattern. No PRAGMA (D1 rejects it).
-- ---------------------------------------------------------------------------

-- One row per rule: alert-state memory with a compare-and-set version.
-- write_token is the random token of the commit that last advanced the row;
-- the other statements of that commit's batch insert only if it matches.
CREATE TABLE IF NOT EXISTS alert_rule_state (
  rule_id          TEXT PRIMARY KEY REFERENCES alert_rules(id) ON DELETE CASCADE,
  version          INTEGER NOT NULL CHECK (version >= 1),
  memory_json      TEXT NOT NULL,
  write_token      TEXT NOT NULL,
  replay_seed_at   INTEGER,            -- 30-day retention (#494): replay starts here
  replay_seed_json TEXT,
  updated_at       INTEGER NOT NULL
);

-- Transitions, unique by deterministic id ast:<rule>:<type>:<at>.
CREATE TABLE IF NOT EXISTS alert_events (
  id          TEXT PRIMARY KEY,
  rule_id     TEXT NOT NULL REFERENCES alert_rules(id) ON DELETE CASCADE,
  type        TEXT NOT NULL,
  at          INTEGER NOT NULL,
  event_json  TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_alert_events_rule ON alert_events (rule_id, at);

-- Per-tick observation log for replay; pruned to 30 days into the seed above.
CREATE TABLE IF NOT EXISTS alert_observations (
  rule_id  TEXT NOT NULL REFERENCES alert_rules(id) ON DELETE CASCADE,
  at       INTEGER NOT NULL,
  obs_json TEXT NOT NULL,
  PRIMARY KEY (rule_id, at)
);

CREATE TABLE alert_deliveries_rebuild (
  id              TEXT PRIMARY KEY,
  rule_id         TEXT NOT NULL REFERENCES alert_rules(id) ON DELETE CASCADE,
  channel_id      TEXT REFERENCES alert_channels(id) ON DELETE SET NULL,
  user_id         TEXT NOT NULL,
  fired_at        INTEGER NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('queued', 'sending', 'sent', 'retry_scheduled',
                                                  'failed', 'deferred', 'deduplicated', 'suppressed')),
  payload_json    TEXT NOT NULL,
  error_message   TEXT,
  delivered_at    INTEGER,
  -- #228 columns; NULL on rows written by the pre-#228 cron.
  event_id        TEXT,
  reason          TEXT,
  attempt         INTEGER NOT NULL DEFAULT 0,
  next_at         INTEGER,
  claimed_at      INTEGER,
  until_at        INTEGER,
  message_id      TEXT,
  row_json        TEXT
);
INSERT INTO alert_deliveries_rebuild
  (id, rule_id, channel_id, user_id, fired_at, status, payload_json, error_message, delivered_at)
SELECT id, rule_id, channel_id, user_id, fired_at, status, payload_json, error_message, delivered_at
FROM alert_deliveries;
DROP TABLE alert_deliveries;
ALTER TABLE alert_deliveries_rebuild RENAME TO alert_deliveries;

CREATE INDEX IF NOT EXISTS idx_alert_deliveries_rule ON alert_deliveries (rule_id, fired_at DESC);
CREATE INDEX IF NOT EXISTS idx_alert_deliveries_user ON alert_deliveries (user_id, fired_at DESC);
CREATE INDEX IF NOT EXISTS idx_alert_deliveries_event ON alert_deliveries (event_id);
CREATE INDEX IF NOT EXISTS idx_alert_deliveries_due ON alert_deliveries (status, next_at);
