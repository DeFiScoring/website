-- 0005 The knowledge event logs (INT-022 #1090, INT-023 #1091, INT-025 #1093,
-- INT-026 #1094).
--
-- The crosswalk, rights, admission and reviewer-authorization libraries each
-- rebuild their whole state from an ordered log of events, and until now kept
-- that log only in memory. Each log is one stream here. The adapter is
-- tools/intel/lib/event-log.mjs.
--
-- An event is stored as the exact JSON text it was written as. hash covers the
-- stream, the position, the text and the hash before it, so an event cannot be
-- changed, dropped or moved without the rest failing to verify.
CREATE TABLE IF NOT EXISTS ei_event_log (
  stream      TEXT    NOT NULL CHECK (stream IN ('crosswalk', 'rights', 'admission', 'reviewer-authz')),
  seq         INTEGER NOT NULL CHECK (seq >= 1),
  event_json  TEXT    NOT NULL CHECK (json_valid(event_json) AND length(event_json) <= 262144),
  prev_hash   TEXT    NOT NULL CHECK (length(prev_hash) = 64 AND prev_hash NOT GLOB '*[^0-9a-f]*'),
  hash        TEXT    NOT NULL CHECK (length(hash) = 64 AND hash NOT GLOB '*[^0-9a-f]*'),
  recorded_at INTEGER NOT NULL CHECK (recorded_at > 0),
  PRIMARY KEY (stream, seq)
);

-- Only the next position, on top of the current last event. Two writers cannot
-- both take it, and INSERT OR REPLACE cannot rewrite an earlier one (SQLite
-- does not run delete triggers for REPLACE).
CREATE TRIGGER IF NOT EXISTS trg_ei_event_log_next BEFORE INSERT ON ei_event_log
WHEN NEW.seq <> 1 + COALESCE((SELECT MAX(seq) FROM ei_event_log WHERE stream = NEW.stream), 0)
  OR NEW.prev_hash <> COALESCE((SELECT hash FROM ei_event_log WHERE stream = NEW.stream ORDER BY seq DESC LIMIT 1), '0000000000000000000000000000000000000000000000000000000000000000')
BEGIN SELECT RAISE(ABORT, 'ei_event_log: not the next event of its stream'); END;
CREATE TRIGGER IF NOT EXISTS trg_ei_event_log_no_update BEFORE UPDATE ON ei_event_log
BEGIN SELECT RAISE(ABORT, 'ei_event_log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_ei_event_log_no_delete BEFORE DELETE ON ei_event_log
BEGIN SELECT RAISE(ABORT, 'ei_event_log is append-only'); END;

INSERT INTO ei_schema_versions (version, name, applied_note) VALUES (5, '0005_intel_event_log', 'crosswalk, rights, admission and authorization event logs');
