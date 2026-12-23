-- 0072: stored report records and their history (#234).
-- Slot claimed by DFS-20261223-S07N on #200 (issuecomment-8013282353).
--
-- A row holds one generated report: the typed snapshot, the identifiers it was
-- built from and a hash over both. Every format is rendered from the row.
-- Contract: docs/data-contracts/report-record.md ("Storage and routes").
--
-- Additive only. Rows are written only when REPORT_RECORDS_ENABLED is "true"
-- and REPORT_RETENTION_DAYS is set; both are unset. account-delete.js and
-- account-export.js list the tables. Rollback: leave the variables unset.

CREATE TABLE IF NOT EXISTS report_records (
  id               TEXT PRIMARY KEY CHECK (id GLOB 'rpt_*' AND length(id) = 30),
  owner_user_id    TEXT NOT NULL,
  record_schema    TEXT NOT NULL,
  type             TEXT NOT NULL CHECK (type IN ('asset','comparison','portfolio_exposure','lookthrough','scenario_run','incident')),
  subject_type     TEXT,
  subject_id       TEXT,
  inputs_json      TEXT CHECK (inputs_json IS NULL OR json_valid(inputs_json)),
  snapshot_schema  TEXT,
  snapshot_json    TEXT CHECK (snapshot_json IS NULL OR json_valid(snapshot_json)),
  content_hash     TEXT CHECK (content_hash IS NULL OR content_hash GLOB 'sha256:*'),
  request_key      TEXT,                     -- a retried request returns the same report
  request_digest   TEXT,
  created_at       TEXT NOT NULL,
  expires_at       TEXT NOT NULL,            -- fixed when the report is made
  deleted_at       TEXT,
  UNIQUE (owner_user_id, request_key),
  -- A deleted report keeps its id, type and times. Its content is gone.
  CHECK ((deleted_at IS NULL) = (snapshot_json IS NOT NULL)),
  CHECK ((deleted_at IS NULL) = (inputs_json IS NOT NULL)),
  CHECK ((deleted_at IS NULL) = (subject_id IS NOT NULL)),
  CHECK ((deleted_at IS NULL) = (content_hash IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_report_records_owner ON report_records (owner_user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_report_records_expiry ON report_records (expires_at) WHERE deleted_at IS NULL;

-- One hash chain per report: made, checked, deleted. No figure or subject.
CREATE TABLE IF NOT EXISTS report_record_events (
  report_id      TEXT NOT NULL,
  seq            INTEGER NOT NULL CHECK (seq >= 1),
  owner_user_id  TEXT NOT NULL,
  action         TEXT NOT NULL CHECK (action IN ('created','verified','integrity_failure','deleted','expired')),
  detail_json    TEXT NOT NULL CHECK (json_valid(detail_json)),
  at             TEXT NOT NULL,
  prev_hash      TEXT NOT NULL,
  entry_hash     TEXT NOT NULL,
  PRIMARY KEY (report_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_report_record_events_owner ON report_record_events (owner_user_id);

-- INSERT OR REPLACE does not fire delete triggers, so it is refused here.
CREATE TRIGGER IF NOT EXISTS report_records_no_replace BEFORE INSERT ON report_records
WHEN EXISTS (SELECT 1 FROM report_records WHERE id = NEW.id)
BEGIN SELECT RAISE(ABORT, 'report_records: the id is taken'); END;

-- The only change a stored report allows is deletion of its content.
CREATE TRIGGER IF NOT EXISTS report_records_fixed BEFORE UPDATE ON report_records
WHEN OLD.deleted_at IS NOT NULL OR NEW.deleted_at IS NULL OR NEW.id IS NOT OLD.id OR NEW.owner_user_id IS NOT OLD.owner_user_id
  OR NEW.record_schema IS NOT OLD.record_schema OR NEW.type IS NOT OLD.type OR NEW.created_at IS NOT OLD.created_at OR NEW.expires_at IS NOT OLD.expires_at
BEGIN SELECT RAISE(ABORT, 'report_records: a stored report cannot be changed'); END;

CREATE TRIGGER IF NOT EXISTS report_record_events_no_replace BEFORE INSERT ON report_record_events
WHEN EXISTS (SELECT 1 FROM report_record_events WHERE report_id = NEW.report_id AND seq = NEW.seq)
BEGIN SELECT RAISE(ABORT, 'report_record_events: the entry exists'); END;

CREATE TRIGGER IF NOT EXISTS report_record_events_fixed BEFORE UPDATE ON report_record_events
BEGIN SELECT RAISE(ABORT, 'report_record_events: append only'); END;

-- History goes only after its report row, which is how an account is erased.
CREATE TRIGGER IF NOT EXISTS report_record_events_kept BEFORE DELETE ON report_record_events
WHEN EXISTS (SELECT 1 FROM report_records WHERE id = OLD.report_id)
BEGIN SELECT RAISE(ABORT, 'report_record_events: append only'); END;
