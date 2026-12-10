-- Job, run, checkpoint and work-item state for scheduled work (#142).
--
-- Slot 0016 is registered for #142 in the #200 coordination ledger (0015 is
-- the account-identities migration in #256). Additive only: no existing
-- table is altered, and a Worker that does not know these tables keeps
-- working. Contract: docs/data-contracts/job-state.md.
--
-- Units: every *_at / *_ms column is unix milliseconds, UTC.

-- One row per job kind. Budgets are configuration, not limits the database
-- enforces; NULL means "use the code default".
CREATE TABLE IF NOT EXISTS jobs (
  name                TEXT PRIMARY KEY,          -- e.g. 'rescore', 'alert-scan'
  owner_issue         TEXT,                      -- e.g. '#143'
  schedule            TEXT,                      -- cron expression or 'manual'
  enabled             INTEGER NOT NULL DEFAULT 1,
  budget_subrequests  INTEGER,
  budget_items        INTEGER,
  lease_ms            INTEGER,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL
);

-- One row per invocation, written at start and closed at finish. A row with
-- finished_at NULL past lease_expires_at is an unfinished run (crash, CPU
-- limit, eviction), never a success.
CREATE TABLE IF NOT EXISTS job_runs (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  job               TEXT NOT NULL,
  trigger           TEXT NOT NULL DEFAULT 'cron',   -- cron | manual | backfill | replay
  scheduled_at      INTEGER,                          -- the scheduler's time, when it gave one
  started_at        INTEGER NOT NULL,
  lease_expires_at  INTEGER NOT NULL,
  finished_at       INTEGER,
  outcome           TEXT CHECK (outcome IS NULL OR outcome IN ('ok', 'partial', 'failed', 'skipped', 'aborted')),
  items_attempted   INTEGER NOT NULL DEFAULT 0,
  items_succeeded   INTEGER NOT NULL DEFAULT 0,
  items_failed      INTEGER NOT NULL DEFAULT 0,
  subrequests_used  INTEGER NOT NULL DEFAULT 0,
  error_class       TEXT,
  detail            TEXT,                             -- short, no secrets, no personal data
  release           TEXT                              -- release SHA, when known
);
CREATE INDEX IF NOT EXISTS idx_job_runs_job_started ON job_runs(job, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_job_runs_job_outcome ON job_runs(job, outcome, finished_at DESC);
CREATE INDEX IF NOT EXISTS idx_job_runs_open ON job_runs(lease_expires_at) WHERE finished_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_job_runs_started ON job_runs(started_at);

-- Resumable position per job and partition (chain, source, cohort...).
-- `version` is the compare-and-set token: an advance names the version it
-- read, and loses if anyone advanced in between.
CREATE TABLE IF NOT EXISTS job_checkpoints (
  job            TEXT NOT NULL,
  partition_key  TEXT NOT NULL,
  cursor         TEXT NOT NULL,                       -- opaque to this table
  as_of          INTEGER,                             -- data time the cursor represents
  version        INTEGER NOT NULL,
  run_id         INTEGER,                             -- job_runs.id that advanced it
  updated_at     INTEGER NOT NULL,
  PRIMARY KEY (job, partition_key)
);

-- Optional per-subject queue rows (wallet re-score #143, ingestion #144).
-- `attempts` counts CONSECUTIVE failures and resets on success;
-- `total_attempts` never resets.
CREATE TABLE IF NOT EXISTS work_items (
  job               TEXT NOT NULL,
  subject_type      TEXT NOT NULL,                    -- 'wallet', 'asset', ...
  subject_id        TEXT NOT NULL,
  partition_key     TEXT NOT NULL DEFAULT '',         -- fairness group, e.g. owning account
  state             TEXT NOT NULL DEFAULT 'due'
                    CHECK (state IN ('due', 'in_progress', 'succeeded', 'failed_retryable', 'failed_parked')),
  due_at            INTEGER NOT NULL,
  lease_owner       TEXT,
  lease_expires_at  INTEGER,
  attempts          INTEGER NOT NULL DEFAULT 0,
  total_attempts    INTEGER NOT NULL DEFAULT 0,
  last_attempt_at   INTEGER,
  last_success_at   INTEGER,
  last_error_class  TEXT,
  parked_reason     TEXT,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  PRIMARY KEY (job, subject_type, subject_id)
);
CREATE INDEX IF NOT EXISTS idx_work_items_due ON work_items(job, state, due_at);
CREATE INDEX IF NOT EXISTS idx_work_items_partition ON work_items(job, partition_key, due_at);
CREATE INDEX IF NOT EXISTS idx_work_items_lease ON work_items(job, lease_expires_at) WHERE state = 'in_progress';
