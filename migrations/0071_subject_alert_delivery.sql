-- 0071 · Evaluation and delivery of subject alert rules (#227, #228, #811).
-- Slot claimed on #200 (issuecomment-8012711879).
--
-- The rules of 0060 (`subject_alert_rules`) need the same store as the wallet
-- rules of 0040, but the 0040 tables reference `alert_rules(id)`, so a subject
-- rule cannot be stored there. These four tables have the 0040 columns with
-- the foreign keys pointed at `subject_alert_rules`; worker/lib/alert-store-d1.js
-- serves both sets.
--
-- `config_key` holds the levels the stored memory belongs to, so a rule edited
-- between two runs starts from the beginning instead of being judged with the
-- memory of its old levels.
--
-- Additive: no existing table changes and nothing reads these tables unless
-- SUBJECT_ALERTS_ENABLED is "true".

CREATE TABLE IF NOT EXISTS subject_alert_state (
  rule_id          TEXT PRIMARY KEY REFERENCES subject_alert_rules(id) ON DELETE CASCADE,
  version          INTEGER NOT NULL CHECK (version >= 1),
  memory_json      TEXT NOT NULL CHECK (json_valid(memory_json)),
  config_key       TEXT,
  write_token      TEXT NOT NULL,
  replay_seed_at   INTEGER,
  replay_seed_json TEXT CHECK (replay_seed_json IS NULL OR json_valid(replay_seed_json)),
  updated_at       INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS subject_alert_events (
  id          TEXT PRIMARY KEY,
  rule_id     TEXT NOT NULL REFERENCES subject_alert_rules(id) ON DELETE CASCADE,
  type        TEXT NOT NULL,
  at          INTEGER NOT NULL,
  event_json  TEXT NOT NULL CHECK (json_valid(event_json)),   -- includes the notification content as decided
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_subject_alert_events_rule ON subject_alert_events (rule_id, at);
CREATE INDEX IF NOT EXISTS idx_subject_alert_events_created ON subject_alert_events (created_at);

CREATE TABLE IF NOT EXISTS subject_alert_observations (
  rule_id  TEXT NOT NULL REFERENCES subject_alert_rules(id) ON DELETE CASCADE,
  at       INTEGER NOT NULL,
  obs_json TEXT NOT NULL CHECK (json_valid(obs_json)),
  PRIMARY KEY (rule_id, at)
);

CREATE TABLE IF NOT EXISTS subject_alert_deliveries (
  id              TEXT PRIMARY KEY,                -- one per (event, channel): the durable claim
  rule_id         TEXT NOT NULL REFERENCES subject_alert_rules(id) ON DELETE CASCADE,
  channel_id      TEXT REFERENCES alert_channels(id) ON DELETE SET NULL,
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  fired_at        INTEGER NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('queued', 'sending', 'sent', 'retry_scheduled',
                                                  'failed', 'deferred', 'deduplicated', 'suppressed')),
  payload_json    TEXT NOT NULL,
  error_message   TEXT,
  delivered_at    INTEGER,
  event_id        TEXT NOT NULL,
  reason          TEXT,
  attempt         INTEGER NOT NULL DEFAULT 0,
  next_at         INTEGER,
  claimed_at      INTEGER,
  until_at        INTEGER,
  message_id      TEXT,
  row_json        TEXT
);
CREATE INDEX IF NOT EXISTS idx_subject_alert_deliveries_user ON subject_alert_deliveries (user_id, fired_at DESC);
CREATE INDEX IF NOT EXISTS idx_subject_alert_deliveries_event ON subject_alert_deliveries (event_id);
CREATE INDEX IF NOT EXISTS idx_subject_alert_deliveries_due ON subject_alert_deliveries (status, next_at);
