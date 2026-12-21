-- intel-metadata-db, migration 0001 (INT-005, #1073).
-- Synthetic-only schema for the isolated intel system. Every table carries the
-- intel_ prefix; nothing here references the production defi_health database.
CREATE TABLE IF NOT EXISTS intel_submissions (
  id TEXT PRIMARY KEY,
  identity TEXT NOT NULL,
  received_at TEXT NOT NULL,
  bytes INTEGER NOT NULL CHECK (bytes >= 0),
  sha256 TEXT NOT NULL,
  retention_class TEXT NOT NULL,
  state TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS intel_submissions_received ON intel_submissions (received_at);

CREATE TABLE IF NOT EXISTS intel_audit_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  subject TEXT NOT NULL,
  reason TEXT NOT NULL
);
