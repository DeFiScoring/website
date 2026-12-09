-- 0032_endpoint_enrollment.sql — source enrollment workflow (#214)
-- ---------------------------------------------------------------------------
-- Design: docs/data-contracts/endpoint-enrollment.md. Owner: #214.
--
-- A provider-chain endpoint (#204) earns traffic in recorded steps:
-- registered → verifying → shadow → canary → serving (allocation ladder),
-- with roll back, quarantine and retire. provider_endpoints.enrollment_state
-- stays the routing truth; these tables hold the history and the evidence
-- each step was taken on. Every transition row is written in the same batch
-- as the registry change and its durable audit row (#236).
--
-- Additive: no endpoint changes state by applying this migration. Criteria are
-- seeded as provisional values, to be set after baseline measurement (#209).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS endpoint_transitions (
  id               TEXT PRIMARY KEY,
  endpoint_id      TEXT NOT NULL REFERENCES provider_endpoints(id),
  from_state       TEXT,                     -- NULL for registration
  to_state         TEXT NOT NULL,
  from_bps         INTEGER NOT NULL DEFAULT 0,
  to_bps           INTEGER NOT NULL DEFAULT 0,
  endpoint_version INTEGER NOT NULL,         -- registry version after the transition
  actor_id         TEXT NOT NULL,            -- who performed it (system:guard for automatic)
  kind             TEXT NOT NULL CHECK (kind IN ('register','start_verification','verification_passed','verification_failed',
                     'approve_canary','increase','roll_back','quarantine','guard_quarantine','retire')),
  reason           TEXT NOT NULL CHECK (length(trim(reason)) > 0),
  evidence_ref     TEXT,                     -- verification:<id> | shadow:<id> | health:<ref>
  created_at       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_endpoint_transitions_endpoint ON endpoint_transitions (endpoint_id, created_at);

CREATE TABLE IF NOT EXISTS endpoint_verifications (
  id                  TEXT PRIMARY KEY,
  endpoint_id         TEXT NOT NULL REFERENCES provider_endpoints(id),
  passed              INTEGER NOT NULL CHECK (passed IN (0,1)),
  observed_network_id TEXT,
  observed_genesis    TEXT,
  head_number         INTEGER,
  head_hash           TEXT,
  results_json        TEXT NOT NULL CHECK (json_valid(results_json)),   -- per capability probe
  actor_id            TEXT NOT NULL,
  created_at          INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS endpoint_shadow_reports (
  id                    TEXT PRIMARY KEY,
  endpoint_id           TEXT NOT NULL REFERENCES provider_endpoints(id),
  reference_endpoint_id TEXT NOT NULL,
  samples               INTEGER NOT NULL,
  mismatches            INTEGER NOT NULL,
  errors                INTEGER NOT NULL,
  max_lag_blocks        INTEGER,
  passed                INTEGER NOT NULL CHECK (passed IN (0,1)),
  criteria_json         TEXT NOT NULL CHECK (json_valid(criteria_json)),
  detail_json           TEXT NOT NULL CHECK (json_valid(detail_json)),
  actor_id              TEXT NOT NULL,
  created_at            INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_endpoint_shadow_reports_endpoint ON endpoint_shadow_reports (endpoint_id, created_at);

-- Evidence is append-only.
CREATE TRIGGER IF NOT EXISTS trg_endpoint_transitions_append_only_upd BEFORE UPDATE ON endpoint_transitions
BEGIN SELECT RAISE(ABORT, 'enrollment_history_append_only'); END;
CREATE TRIGGER IF NOT EXISTS trg_endpoint_transitions_append_only_del BEFORE DELETE ON endpoint_transitions
BEGIN SELECT RAISE(ABORT, 'enrollment_history_append_only'); END;
CREATE TRIGGER IF NOT EXISTS trg_endpoint_verifications_append_only BEFORE UPDATE ON endpoint_verifications
BEGIN SELECT RAISE(ABORT, 'enrollment_history_append_only'); END;
CREATE TRIGGER IF NOT EXISTS trg_endpoint_shadow_reports_append_only BEFORE UPDATE ON endpoint_shadow_reports
BEGIN SELECT RAISE(ABORT, 'enrollment_history_append_only'); END;

-- Stored criteria, per chain or '*' (provisional; set after baseline, #209).
CREATE TABLE IF NOT EXISTS enrollment_criteria (
  chain_id               TEXT PRIMARY KEY,         -- chains.id or '*'
  min_shadow_samples     INTEGER NOT NULL CHECK (min_shadow_samples > 0),
  max_shadow_mismatches  INTEGER NOT NULL DEFAULT 0 CHECK (max_shadow_mismatches >= 0),
  max_shadow_error_ratio REAL NOT NULL CHECK (max_shadow_error_ratio BETWEEN 0 AND 1),
  max_lag_blocks         INTEGER NOT NULL CHECK (max_lag_blocks >= 0),
  max_report_age_ms      INTEGER NOT NULL CHECK (max_report_age_ms > 0),
  ladder_json            TEXT NOT NULL CHECK (json_valid(ladder_json)),   -- ascending bps rungs, first = canary
  provisional            INTEGER NOT NULL DEFAULT 1,
  updated_at             INTEGER NOT NULL
);
INSERT OR IGNORE INTO enrollment_criteria
  (chain_id, min_shadow_samples, max_shadow_mismatches, max_shadow_error_ratio, max_lag_blocks, max_report_age_ms, ladder_json, provisional, updated_at)
VALUES ('*', 20, 0, 0.05, 10, 86400000, '[100,1000,5000,10000]', 1, 0);

-- Operator notifications for automatic guard actions (outbox for #209/#244).
CREATE TABLE IF NOT EXISTS endpoint_events (
  id          TEXT PRIMARY KEY,
  endpoint_id TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('guard_quarantine','retired','verification_failed')),
  signal      TEXT,
  detail_json TEXT,
  created_at  INTEGER NOT NULL,
  delivered_at INTEGER
);

-- Batch guard: a statement `INSERT INTO batch_guards (ok) SELECT <condition>`
-- aborts the whole batch with 'cas_conflict' when the condition is false
-- (e.g. a compare-and-swap earlier in the batch did not apply), and is a
-- no-op otherwise. Nothing is ever stored.
CREATE TABLE IF NOT EXISTS batch_guards (ok INTEGER);
CREATE TRIGGER IF NOT EXISTS trg_batch_guards_fail BEFORE INSERT ON batch_guards
WHEN NEW.ok IS NOT 1
BEGIN
  SELECT RAISE(ABORT, 'cas_conflict');
END;
CREATE TRIGGER IF NOT EXISTS trg_batch_guards_pass BEFORE INSERT ON batch_guards
WHEN NEW.ok IS 1
BEGIN
  SELECT RAISE(IGNORE);
END;
