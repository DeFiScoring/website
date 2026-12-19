-- 0043: protocol control events (#508).
-- Slot reserved for S06 / #649 on #200 (issuecomment-7715825080: "write the DDL
-- under this name"); used by the S06 migration-slot wiring claim
-- (issuecomment-7873950225).
--
-- The DDL is CONTROL_EVENTS_SCHEMA from worker/lib/control-events-d1.js,
-- unchanged; test/control-events-d1.mjs fails if the two ever differ.
-- Contract: docs/data-contracts/control-events.md (control-events/1).
--
-- Additive only: five new tables, no existing table read or changed. Events
-- are create-only (INSERT OR IGNORE on event_key); a reorg marks rows
-- superseded_by_reorg and never deletes them. Nothing constructs the store
-- until the owner sets CONTROL_EVENTS_ENABLED and a deployment catalogue
-- (worker/lib/control-events-job.js).

CREATE TABLE IF NOT EXISTS control_event_cursors (
  deployment_id TEXT PRIMARY KEY,
  cursor_json   TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS control_events (
  seq           INTEGER PRIMARY KEY AUTOINCREMENT,
  event_key     TEXT NOT NULL UNIQUE,
  deployment_id TEXT NOT NULL,
  protocol      TEXT NOT NULL,
  family        TEXT NOT NULL,
  state         TEXT NOT NULL CHECK (state IN ('observed','superseded_by_reorg')),
  chain_id      INTEGER NOT NULL,
  block_number  INTEGER NOT NULL,
  block_hash    TEXT NOT NULL,
  observed_at   TEXT NOT NULL,
  ingested_at   TEXT NOT NULL,
  superseded_at TEXT,
  envelope_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS control_events_deployment_block ON control_events (deployment_id, state, block_number);
CREATE TABLE IF NOT EXISTS control_event_coverage (
  deployment_id TEXT PRIMARY KEY,
  state         TEXT NOT NULL CHECK (state IN ('monitored','lagging','not_monitored','source_unavailable')),
  checked_at    TEXT NOT NULL,
  row_json      TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS control_event_runs (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  at       TEXT NOT NULL,
  run_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS control_event_consumers (
  consumer TEXT PRIMARY KEY,
  last_seq INTEGER NOT NULL
);
