-- Proposed (#750): append-only case events behind an accepted correction.
-- NOT a migration; a slot is requested on #200. Work assignment stays in
-- #235's review queue; this table holds only the case file.
CREATE TABLE IF NOT EXISTS correction_case_events (
  case_id     TEXT NOT NULL,
  seq         INTEGER NOT NULL CHECK (seq >= 1),
  type        TEXT NOT NULL,      -- opened, classified, interim_action, assessment_sealed, revealed, adjudicated, notice_issued, delivery
  at          TEXT NOT NULL,
  body_json   TEXT NOT NULL,      -- statement, times, source, method, artifact digest, descendants, authority; sealed commitments only until reveal
  prev_hash   TEXT,
  hash        TEXT NOT NULL,
  PRIMARY KEY (case_id, seq)
);
CREATE TRIGGER IF NOT EXISTS correction_case_events_no_update
  BEFORE UPDATE ON correction_case_events BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER IF NOT EXISTS correction_case_events_no_delete
  BEFORE DELETE ON correction_case_events BEGIN SELECT RAISE(ABORT, 'append-only'); END;
