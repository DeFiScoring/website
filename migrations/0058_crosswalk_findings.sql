-- 0058 · Crosswalk run ledger and reconciliation findings (#154). Slot per
-- the #200 first-request rule: 0056 went to S07 (#973), 0057 to S10, so S14's
-- request (issuecomment-7824548349) moved to 0058 (issuecomment-7826236168).
-- Renamed if session 03 allocates another number.
--
-- Additive: two new tables, no existing table altered. The pure diff is
-- worker/lib/reconcile.js; the writes are worker/lib/crosswalk-store.js. The
-- contract is docs/data-contracts/registry.md, "Crosswalk findings and runs".
--
-- crosswalk_runs: one row per provider per job run, append-only. A run that is
-- not complete may clear no finding (CHECK below), so an outage is never read
-- as a resolution. missing_json carries the delisting counters forward.
--
-- crosswalk_findings: one row per occurrence of a finding. At most one open
-- row per dedupe key (unique partial index). Identity columns never change;
-- closed rows are frozen; nothing is deleted. Neither table is a registry_*
-- table and neither changes registry_identifier_mappings: closing a mapping
-- stays a steward write through worker/lib/registry.js.

CREATE TABLE IF NOT EXISTS crosswalk_runs (
  run_id              TEXT    NOT NULL CHECK (length(run_id) > 0),       -- job run id (#109) or steward run id
  provider            TEXT    NOT NULL CHECK (provider <> '' AND provider NOT GLOB '*[^a-z0-9_-]*'),
  status              TEXT    NOT NULL CHECK (status IN ('complete','partial','unavailable','provider-silent')),
  reconcile_version   TEXT    NOT NULL CHECK (length(reconcile_version) > 0),
  items_listed        INTEGER NOT NULL CHECK (items_listed >= 0),
  findings_opened     INTEGER NOT NULL CHECK (findings_opened >= 0),
  findings_reobserved INTEGER NOT NULL CHECK (findings_reobserved >= 0),
  findings_suppressed INTEGER NOT NULL CHECK (findings_suppressed >= 0),  -- same key already accepted or dismissed
  findings_cleared    INTEGER NOT NULL CHECK (findings_cleared >= 0),
  missing_json        TEXT    NOT NULL DEFAULT '{}' CHECK (json_valid(missing_json) AND json_type(missing_json) = 'object'),
  coverage_json       TEXT    NOT NULL DEFAULT '{}' CHECK (json_valid(coverage_json) AND json_type(coverage_json) = 'object'),
  -- provenance
  observed_at         INTEGER NOT NULL,            -- unix ms UTC: the listing's observation time
  recorded_at         INTEGER NOT NULL,            -- unix ms UTC: when this row was written
  recorded_by         TEXT    NOT NULL CHECK (length(recorded_by) > 0),
  evidence_locator    TEXT    NOT NULL CHECK (length(evidence_locator) > 0),
  evidence_hash       TEXT    CHECK (evidence_hash IS NULL OR (length(evidence_hash) = 64 AND evidence_hash NOT GLOB '*[^0-9a-f]*')),
  PRIMARY KEY (run_id, provider),
  CHECK (status = 'complete' OR findings_cleared = 0)
);

CREATE TRIGGER IF NOT EXISTS trg_crosswalk_runs_no_update BEFORE UPDATE ON crosswalk_runs
BEGIN SELECT RAISE(ABORT, 'crosswalk_runs is append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_crosswalk_runs_no_delete BEFORE DELETE ON crosswalk_runs
BEGIN SELECT RAISE(ABORT, 'crosswalk_runs is append-only'); END;

CREATE INDEX IF NOT EXISTS idx_crosswalk_runs_provider
  ON crosswalk_runs (provider, recorded_at);

CREATE TABLE IF NOT EXISTS crosswalk_findings (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  dedupe_key        TEXT    NOT NULL CHECK (length(dedupe_key) = 64 AND dedupe_key NOT GLOB '*[^0-9a-f]*'),
  finding_type      TEXT    NOT NULL CHECK (finding_type IN ('new-candidate','mapping-conflict','attribute-divergence','delisted-at-provider','provider-silent')),
  provider          TEXT    NOT NULL CHECK (provider <> '' AND provider NOT GLOB '*[^a-z0-9_+-]*'),  -- 'a+b' for cross-provider findings
  subject_key       TEXT    NOT NULL CHECK (length(subject_key) > 0),
  sides_json        TEXT    NOT NULL CHECK (json_valid(sides_json) AND json_type(sides_json) = 'array' AND json_array_length(sides_json) >= 1),
  subjects_json     TEXT    NOT NULL DEFAULT '[]' CHECK (json_valid(subjects_json) AND json_type(subjects_json) = 'array'),
  detail_json       TEXT    NOT NULL DEFAULT '{}' CHECK (json_valid(detail_json) AND json_type(detail_json) = 'object'),
  reconcile_version TEXT    NOT NULL CHECK (length(reconcile_version) > 0),
  observed_at       INTEGER NOT NULL,              -- unix ms UTC: when the providers' listings were observed
  first_run_id      TEXT    NOT NULL,
  recorded_at       INTEGER NOT NULL,              -- unix ms UTC: when this occurrence was opened
  recorded_by       TEXT    NOT NULL CHECK (length(recorded_by) > 0),
  last_run_id       TEXT    NOT NULL,
  last_observed_at  INTEGER NOT NULL,
  state             TEXT    NOT NULL DEFAULT 'open' CHECK (state IN ('open','cleared','accepted','dismissed')),
  closed_at         INTEGER,                       -- unix ms UTC: recorded time of the close
  closed_by         TEXT,                          -- 'steward:<id>' or the clearing run's recorded_by
  close_reason      TEXT,
  closed_run_id     TEXT,                          -- set when a complete run cleared it
  CHECK (last_observed_at >= observed_at),
  CHECK ((state = 'open') = (closed_at IS NULL)),
  CHECK (state = 'open' OR (closed_by IS NOT NULL AND length(close_reason) > 0)),
  CHECK ((state = 'cleared') = (closed_run_id IS NOT NULL)),
  CHECK (state NOT IN ('accepted','dismissed') OR closed_by GLOB 'steward:?*')
);

CREATE TRIGGER IF NOT EXISTS trg_crosswalk_findings_no_delete BEFORE DELETE ON crosswalk_findings
BEGIN SELECT RAISE(ABORT, 'crosswalk_findings: rows are closed, never deleted'); END;

CREATE TRIGGER IF NOT EXISTS trg_crosswalk_findings_immutable BEFORE UPDATE ON crosswalk_findings
WHEN OLD.state <> 'open' OR
       NEW.id IS NOT OLD.id OR
       NEW.dedupe_key IS NOT OLD.dedupe_key OR
       NEW.finding_type IS NOT OLD.finding_type OR
       NEW.provider IS NOT OLD.provider OR
       NEW.subject_key IS NOT OLD.subject_key OR
       NEW.sides_json IS NOT OLD.sides_json OR
       NEW.subjects_json IS NOT OLD.subjects_json OR
       NEW.detail_json IS NOT OLD.detail_json OR
       NEW.reconcile_version IS NOT OLD.reconcile_version OR
       NEW.observed_at IS NOT OLD.observed_at OR
       NEW.first_run_id IS NOT OLD.first_run_id OR
       NEW.recorded_at IS NOT OLD.recorded_at OR
       NEW.recorded_by IS NOT OLD.recorded_by OR
       NEW.last_observed_at < OLD.last_observed_at
BEGIN SELECT RAISE(ABORT, 'crosswalk_findings: closed rows and identity columns are immutable'); END;

CREATE UNIQUE INDEX IF NOT EXISTS uq_crosswalk_findings_open
  ON crosswalk_findings (dedupe_key) WHERE state = 'open';
CREATE INDEX IF NOT EXISTS idx_crosswalk_findings_key
  ON crosswalk_findings (dedupe_key, id);
CREATE INDEX IF NOT EXISTS idx_crosswalk_findings_state
  ON crosswalk_findings (state, provider);
