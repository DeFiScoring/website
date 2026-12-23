-- 0044_compute_runs.sql — offline computation runs and their verified imports (#529)
-- ---------------------------------------------------------------------------
-- Contract: docs/data-contracts/compute-run.md. Store: worker/lib/compute-run-d1.js.
-- Slot reserved on #200 for #529 (comment 7715343738). It lands after 0045-0063;
-- it only creates new tables, so it does not depend on the order it is applied in.
--
-- One row per run in compute_runs, written before anything is dispatched.
-- `state` is changed only by the store, in one batch with the numbered
-- transition row that explains it, after a compare-and-swap through
-- batch_guards (migration 0035). That rule is in the store and not in an insert
-- trigger, because restoring a D1 export re-inserts rows in table order.
--
-- An output's bytes live in the evidence store (evidence_objects, class
-- `artifacts`); compute_run_outputs maps a run's path to that content hash.
--
-- Never stored here: a completion credential (only its hash), a wallet address
-- or an account identifier (the manifest validator refuses them).
--
-- Additive: applying it runs nothing, and an import changes no active model
-- version or published snapshot. Rollback: stop calling the store; rows remain.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS compute_runs (
  run_id                  TEXT PRIMARY KEY,
  idempotency_key         TEXT NOT NULL UNIQUE,
  manifest_json           TEXT NOT NULL,
  manifest_hash           TEXT NOT NULL CHECK (manifest_hash GLOB 'sha256:*' AND length(manifest_hash) = 71),
  input_manifest_hash     TEXT NOT NULL CHECK (input_manifest_hash GLOB 'sha256:*' AND length(input_manifest_hash) = 71),
  state                   TEXT NOT NULL CHECK (state IN ('requested','dispatched','running','succeeded','failed','cancelled','expired','imported','rejected')),
  requested_at            TEXT NOT NULL,
  updated_at              TEXT NOT NULL,
  imported_envelope_hash  TEXT,
  imported_envelope_json  TEXT,
  CHECK ((state = 'imported') = (imported_envelope_hash IS NOT NULL)),
  CHECK ((imported_envelope_hash IS NULL) = (imported_envelope_json IS NULL))
);
CREATE INDEX IF NOT EXISTS idx_compute_runs_state ON compute_runs (state, updated_at);

-- What was requested never changes, and a finished run is never reopened.
CREATE TRIGGER IF NOT EXISTS compute_runs_request_immutable BEFORE UPDATE ON compute_runs
WHEN NEW.run_id IS NOT OLD.run_id OR NEW.idempotency_key IS NOT OLD.idempotency_key
  OR NEW.manifest_json IS NOT OLD.manifest_json OR NEW.manifest_hash IS NOT OLD.manifest_hash
  OR NEW.input_manifest_hash IS NOT OLD.input_manifest_hash OR NEW.requested_at IS NOT OLD.requested_at
BEGIN SELECT RAISE(ABORT, 'compute_runs: the request is immutable'); END;
CREATE TRIGGER IF NOT EXISTS compute_runs_terminal BEFORE UPDATE ON compute_runs
WHEN OLD.state IN ('imported','rejected','failed','cancelled','expired')
BEGIN SELECT RAISE(ABORT, 'compute_runs: a finished run cannot change'); END;
CREATE TRIGGER IF NOT EXISTS compute_runs_no_delete BEFORE DELETE ON compute_runs
BEGIN SELECT RAISE(ABORT, 'compute_runs rows are never deleted'); END;

CREATE TABLE IF NOT EXISTS compute_run_transitions (
  run_id      TEXT NOT NULL REFERENCES compute_runs(run_id),
  seq         INTEGER NOT NULL CHECK (seq >= 0),
  from_state  TEXT,
  to_state    TEXT NOT NULL,
  at          TEXT NOT NULL,
  detail_json TEXT,
  PRIMARY KEY (run_id, seq),
  CHECK ((seq = 0) = (from_state IS NULL))
);
CREATE TRIGGER IF NOT EXISTS compute_run_transitions_no_update BEFORE UPDATE ON compute_run_transitions
BEGIN SELECT RAISE(ABORT, 'compute_run_transitions is append-only'); END;
CREATE TRIGGER IF NOT EXISTS compute_run_transitions_no_delete BEFORE DELETE ON compute_run_transitions
BEGIN SELECT RAISE(ABORT, 'compute_run_transitions is append-only'); END;

CREATE TABLE IF NOT EXISTS compute_run_credentials (
  token_hash  TEXT PRIMARY KEY CHECK (token_hash GLOB 'sha256:*' AND length(token_hash) = 71),
  run_id      TEXT NOT NULL REFERENCES compute_runs(run_id),
  expires_at  TEXT NOT NULL,
  used_at     TEXT
);
-- The one permitted change is unused -> used.
CREATE TRIGGER IF NOT EXISTS compute_run_credentials_single_use BEFORE UPDATE ON compute_run_credentials
WHEN NOT (OLD.used_at IS NULL AND NEW.used_at IS NOT NULL
  AND NEW.token_hash IS OLD.token_hash AND NEW.run_id IS OLD.run_id AND NEW.expires_at IS OLD.expires_at)
BEGIN SELECT RAISE(ABORT, 'compute_run_credentials: the only permitted change is unused -> used'); END;

-- Create-only: which stored object each output path of a run is.
CREATE TABLE IF NOT EXISTS compute_run_outputs (
  run_id  TEXT NOT NULL REFERENCES compute_runs(run_id),
  path    TEXT NOT NULL,
  ref     TEXT NOT NULL REFERENCES evidence_objects(ref),
  PRIMARY KEY (run_id, path)
);
CREATE TRIGGER IF NOT EXISTS compute_run_outputs_no_update BEFORE UPDATE ON compute_run_outputs
BEGIN SELECT RAISE(ABORT, 'compute_run_outputs is create-only'); END;
CREATE TRIGGER IF NOT EXISTS compute_run_outputs_no_delete BEFORE DELETE ON compute_run_outputs
BEGIN SELECT RAISE(ABORT, 'compute_run_outputs is create-only'); END;

CREATE TABLE IF NOT EXISTS compute_run_rejections (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id        TEXT NOT NULL REFERENCES compute_runs(run_id),
  at            TEXT NOT NULL,
  reason        TEXT NOT NULL,
  detail_json   TEXT,
  envelope_hash TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_compute_run_rejections_run ON compute_run_rejections (run_id, id);
CREATE TRIGGER IF NOT EXISTS compute_run_rejections_no_update BEFORE UPDATE ON compute_run_rejections
BEGIN SELECT RAISE(ABORT, 'compute_run_rejections is append-only'); END;
CREATE TRIGGER IF NOT EXISTS compute_run_rejections_no_delete BEFORE DELETE ON compute_run_rejections
BEGIN SELECT RAISE(ABORT, 'compute_run_rejections is append-only'); END;
