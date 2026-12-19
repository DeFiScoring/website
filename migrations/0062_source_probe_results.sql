-- 0062: source-monitor probe results (#201).
-- Slot claimed for #201 by the S06 migration-slot wiring on #200
-- (issuecomment-7873950225).
--
-- The DDL is PROBE_RESULTS_SCHEMA from worker/lib/source-probe-results-d1.js,
-- unchanged; test/source-monitor.mjs fails if the two ever differ.
-- Contract: docs/data-contracts/source-monitor.md (version 2).
--
-- Additive only: one new table, kept apart from every product table; no
-- existing table is read or changed. request holds the credential-free
-- locator (#194 safeLocator), never a URL. Nothing writes here until the
-- monitor is scheduled (#193) with its own credentials (S07).

CREATE TABLE IF NOT EXISTS source_probe_results (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id          TEXT NOT NULL,
  probe_id           TEXT NOT NULL,
  request            TEXT NOT NULL CHECK (instr(request, '://') = 0),
  at                 TEXT NOT NULL,
  at_ms              INTEGER NOT NULL,
  ok                 INTEGER NOT NULL CHECK (ok IN (0, 1)),
  attempts           INTEGER NOT NULL CHECK (attempts >= 0),
  latency_ms         INTEGER,
  http_status        INTEGER,
  error              TEXT,
  refused            TEXT,
  drift_json         TEXT,
  value              REAL,
  data_as_of         INTEGER,
  retry_after_s      INTEGER,
  freshness_dataset  TEXT,
  recorded_at        TEXT NOT NULL,
  UNIQUE (source_id, probe_id, at_ms),
  CHECK ((ok = 1 AND error IS NULL) OR (ok = 0 AND error IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS source_probe_results_source_at ON source_probe_results (source_id, at_ms);
CREATE INDEX IF NOT EXISTS source_probe_results_at ON source_probe_results (at_ms);
