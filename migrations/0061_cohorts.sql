-- 0061: cohorts and the current-cohort pointer (#198).
-- Slot released by S32 and claimed for #198 by the S06 migration-slot wiring
-- on #200 (issuecomment-7873950225).
--
-- The DDL is COHORTS_SCHEMA from worker/lib/cohorts-d1.js, unchanged;
-- test/cohorts-d1.mjs fails if the two ever differ.
-- Contract: docs/data-contracts/cohorts.md (version 1).
--
-- Additive only: two new tables, no existing table read or changed. A row
-- holds the cohort's canonical bytes (serializeCohort) and their sha256, which
-- are also the KV copy's bytes. The pointer moves only by compare-and-swap on
-- its version; promoted and superseded rows are never rewritten. Nothing
-- reads or writes these tables until the read endpoints are wired (#110/#111).

CREATE TABLE IF NOT EXISTS cohorts (
  dataset       TEXT NOT NULL,
  cohort_id     TEXT NOT NULL,
  state         TEXT NOT NULL CHECK (state IN ('staging','complete','promoted','superseded','abandoned')),
  as_of         TEXT NOT NULL,
  started_at    TEXT NOT NULL,
  completed_at  TEXT,
  reason        TEXT,
  coverage      REAL,
  partial       INTEGER NOT NULL DEFAULT 0 CHECK (partial IN (0, 1)),
  body          TEXT NOT NULL,
  body_sha256   TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  PRIMARY KEY (dataset, cohort_id)
);
CREATE INDEX IF NOT EXISTS cohorts_dataset_as_of ON cohorts (dataset, as_of);
CREATE TABLE IF NOT EXISTS current_cohort (
  dataset             TEXT PRIMARY KEY,
  cohort_id           TEXT NOT NULL,
  previous_cohort_id  TEXT,
  version             INTEGER NOT NULL CHECK (version >= 1),
  updated_at          TEXT NOT NULL
);
