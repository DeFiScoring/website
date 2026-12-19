-- tools/intel/infra/migrations/0003_intel_register.sql  (INT-021, #1089)
-- Master Register snapshots imported from approved offline exports (one CSV
-- per sheet plus a manifest). The raw bytes of every snapshot are kept in the
-- evidence bucket (ei_artifacts, #1088). Rows are versioned: a re-import of
-- an identical export writes nothing, an unchanged row adds only snapshot
-- membership, and a changed row gets a new version. Nothing is ever updated
-- or deleted.

CREATE TABLE IF NOT EXISTS ei_register_snapshots (
  seq              INTEGER PRIMARY KEY AUTOINCREMENT,          -- import order
  id               TEXT    NOT NULL UNIQUE CHECK (id GLOB 'rsn_*' AND length(id) = 28),
  manifest_bucket  TEXT    NOT NULL DEFAULT 'evidence' CHECK (manifest_bucket = 'evidence'),
  manifest_digest  TEXT    NOT NULL UNIQUE,                    -- the same export is imported once
  register_id      TEXT    NOT NULL CHECK (length(register_id) BETWEEN 1 AND 128),
  method           TEXT    NOT NULL CHECK (method IN ('offline-export', 'restricted-identity')),
  exported_at      INTEGER NOT NULL,
  imported_at      INTEGER NOT NULL,
  contract_version INTEGER NOT NULL CHECK (contract_version >= 1),
  sheet_count      INTEGER NOT NULL CHECK (sheet_count >= 0),
  row_count        INTEGER NOT NULL CHECK (row_count >= 0),
  deviation_count  INTEGER NOT NULL CHECK (deviation_count >= 0),
  FOREIGN KEY (manifest_bucket, manifest_digest) REFERENCES ei_artifacts (bucket, digest)
);

CREATE TABLE IF NOT EXISTS ei_register_snapshot_sheets (
  snapshot_id   TEXT    NOT NULL REFERENCES ei_register_snapshots (id),
  sheet         TEXT    NOT NULL CHECK (length(sheet) BETWEEN 1 AND 100),
  csv_bucket    TEXT    NOT NULL DEFAULT 'evidence' CHECK (csv_bucket = 'evidence'),
  csv_digest    TEXT    NOT NULL,
  status        TEXT    NOT NULL CHECK (status IN ('imported', 'blocked')),
  rows_declared INTEGER NOT NULL CHECK (rows_declared >= 0),   -- manifest
  rows_parsed   INTEGER NOT NULL CHECK (rows_parsed >= 0),     -- CSV data rows
  rows_accepted INTEGER NOT NULL CHECK (rows_accepted >= 0 AND rows_accepted <= rows_parsed),
  header_json   TEXT    NOT NULL,                              -- the header as exported
  PRIMARY KEY (snapshot_id, sheet),
  FOREIGN KEY (csv_bucket, csv_digest) REFERENCES ei_artifacts (bucket, digest)
);
CREATE INDEX IF NOT EXISTS idx_ei_register_snapshot_sheets_sheet ON ei_register_snapshot_sheets (sheet, status);

CREATE TABLE IF NOT EXISTS ei_register_rows (
  sheet             TEXT    NOT NULL CHECK (length(sheet) BETWEEN 1 AND 100),
  row_id            TEXT    NOT NULL CHECK (length(row_id) BETWEEN 1 AND 200),
  version           INTEGER NOT NULL CHECK (version >= 1),
  content_digest    TEXT    NOT NULL CHECK (length(content_digest) = 64 AND content_digest NOT GLOB '*[^0-9a-f]*'),
  data_json         TEXT    NOT NULL,
  first_snapshot_id TEXT    NOT NULL REFERENCES ei_register_snapshots (id),
  PRIMARY KEY (sheet, row_id, version)
);
-- version is contiguous per (sheet, row_id), and a new version must differ
-- from the latest one (an identical row is not a new version).
CREATE TRIGGER IF NOT EXISTS trg_ei_register_rows_version BEFORE INSERT ON ei_register_rows
WHEN NEW.version <> COALESCE((SELECT MAX(version) FROM ei_register_rows WHERE sheet = NEW.sheet AND row_id = NEW.row_id), 0) + 1
  OR NEW.content_digest IS (SELECT content_digest FROM ei_register_rows WHERE sheet = NEW.sheet AND row_id = NEW.row_id ORDER BY version DESC LIMIT 1)
BEGIN SELECT RAISE(ABORT, 'ei_register_rows: version must be contiguous and differ from the latest'); END;

CREATE TABLE IF NOT EXISTS ei_register_snapshot_rows (
  snapshot_id TEXT    NOT NULL REFERENCES ei_register_snapshots (id),
  sheet       TEXT    NOT NULL,
  row_id      TEXT    NOT NULL,
  version     INTEGER NOT NULL,
  PRIMARY KEY (snapshot_id, sheet, row_id),
  FOREIGN KEY (sheet, row_id, version) REFERENCES ei_register_rows (sheet, row_id, version)
);
CREATE INDEX IF NOT EXISTS idx_ei_register_snapshot_rows_row ON ei_register_snapshot_rows (sheet, row_id);

CREATE TABLE IF NOT EXISTS ei_register_deviations (
  snapshot_id TEXT    NOT NULL REFERENCES ei_register_snapshots (id),
  seq         INTEGER NOT NULL CHECK (seq >= 1),
  sheet       TEXT,
  code        TEXT    NOT NULL CHECK (length(code) BETWEEN 1 AND 64),
  severity    TEXT    NOT NULL CHECK (severity IN ('info', 'warning', 'blocking')),
  column_name TEXT,
  row_id      TEXT,
  line        INTEGER,
  detail      TEXT    NOT NULL CHECK (length(detail) <= 2000),
  PRIMARY KEY (snapshot_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_ei_register_deviations_code ON ei_register_deviations (code, sheet);

CREATE TRIGGER IF NOT EXISTS trg_ei_register_snapshots_no_update BEFORE UPDATE ON ei_register_snapshots
BEGIN SELECT RAISE(ABORT, 'ei_register_snapshots is immutable'); END;
CREATE TRIGGER IF NOT EXISTS trg_ei_register_snapshots_no_delete BEFORE DELETE ON ei_register_snapshots
BEGIN SELECT RAISE(ABORT, 'ei_register_snapshots is immutable'); END;
CREATE TRIGGER IF NOT EXISTS trg_ei_register_snapshot_sheets_no_update BEFORE UPDATE ON ei_register_snapshot_sheets
BEGIN SELECT RAISE(ABORT, 'ei_register_snapshot_sheets is immutable'); END;
CREATE TRIGGER IF NOT EXISTS trg_ei_register_snapshot_sheets_no_delete BEFORE DELETE ON ei_register_snapshot_sheets
BEGIN SELECT RAISE(ABORT, 'ei_register_snapshot_sheets is immutable'); END;
CREATE TRIGGER IF NOT EXISTS trg_ei_register_rows_no_update BEFORE UPDATE ON ei_register_rows
BEGIN SELECT RAISE(ABORT, 'ei_register_rows is append-only; a change is a new version'); END;
CREATE TRIGGER IF NOT EXISTS trg_ei_register_rows_no_delete BEFORE DELETE ON ei_register_rows
BEGIN SELECT RAISE(ABORT, 'ei_register_rows is append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_ei_register_snapshot_rows_no_update BEFORE UPDATE ON ei_register_snapshot_rows
BEGIN SELECT RAISE(ABORT, 'ei_register_snapshot_rows is immutable'); END;
CREATE TRIGGER IF NOT EXISTS trg_ei_register_snapshot_rows_no_delete BEFORE DELETE ON ei_register_snapshot_rows
BEGIN SELECT RAISE(ABORT, 'ei_register_snapshot_rows is immutable'); END;
CREATE TRIGGER IF NOT EXISTS trg_ei_register_deviations_no_update BEFORE UPDATE ON ei_register_deviations
BEGIN SELECT RAISE(ABORT, 'ei_register_deviations is append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_ei_register_deviations_no_delete BEFORE DELETE ON ei_register_deviations
BEGIN SELECT RAISE(ABORT, 'ei_register_deviations is append-only'); END;

INSERT INTO ei_schema_versions (version, name, applied_note) VALUES (3, '0003_intel_register', 'Master Register snapshots, versioned rows, deviations');
