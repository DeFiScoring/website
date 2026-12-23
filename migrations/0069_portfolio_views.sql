-- 0069: portfolio snapshot jobs and sealed views (#847).
-- Slot claimed by DFS-20261223-S06N on #200 (issuecomment-8012332649).
--
-- A job is one request to read a portfolio at one cutoff. Its id is derived
-- from account, portfolio, membership version, cutoff and policy revision, so
-- a repeated request finds the same row. It holds the membership snapshot and
-- the list of required sources, both fixed before anything is read.
-- A view is the sealed result. The first is seq 1; a correction is a new row
-- that names the view it supersedes. Neither is ever updated.
-- Contract: docs/data-contracts/portfolio-v1.md.
--
-- Additive only. Deleting a portfolio or its user removes the rows (cascade);
-- worker/lib/account-delete.js and account-export.js list the tables as well.
-- Rollback: leave PORTFOLIO_API_ENABLED unset.

CREATE TABLE IF NOT EXISTS portfolio_view_jobs (
  job_id              TEXT PRIMARY KEY CHECK (job_id GLOB 'job_*'),
  user_id             TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  portfolio_id        TEXT NOT NULL REFERENCES portfolios(id) ON DELETE CASCADE,
  membership_version  INTEGER NOT NULL CHECK (membership_version >= 1),
  cutoff              INTEGER NOT NULL,              -- ms; no observation after it is used
  policy_revision     TEXT NOT NULL,
  policy_json         TEXT NOT NULL CHECK (json_valid(policy_json)),
  snapshot_json       TEXT NOT NULL CHECK (json_valid(snapshot_json)),
  required_json       TEXT NOT NULL CHECK (json_valid(required_json)),
  created_at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_portfolio_view_jobs_portfolio ON portfolio_view_jobs (portfolio_id, cutoff);
CREATE INDEX IF NOT EXISTS idx_portfolio_view_jobs_user ON portfolio_view_jobs (user_id);

CREATE TABLE IF NOT EXISTS portfolio_views (
  job_id      TEXT NOT NULL REFERENCES portfolio_view_jobs(job_id) ON DELETE CASCADE,
  seq         INTEGER NOT NULL CHECK (seq >= 1),
  view_hash   TEXT NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('complete', 'partial', 'rejected')),
  supersedes  TEXT,                                  -- view_hash of seq - 1; NULL for the first
  view_json   TEXT NOT NULL CHECK (json_valid(view_json)),
  sealed_at   INTEGER NOT NULL,
  PRIMARY KEY (job_id, seq),
  UNIQUE (job_id, view_hash),
  CHECK ((seq = 1) = (supersedes IS NULL))
);

CREATE TRIGGER IF NOT EXISTS portfolio_view_jobs_no_update
  BEFORE UPDATE ON portfolio_view_jobs
BEGIN
  SELECT RAISE(ABORT, 'portfolio_view_jobs is append-only');
END;
CREATE TRIGGER IF NOT EXISTS portfolio_views_no_update
  BEFORE UPDATE ON portfolio_views
BEGIN
  SELECT RAISE(ABORT, 'portfolio_views is append-only');
END;
-- INSERT OR REPLACE fires no update trigger, and replacing a job would delete
-- its views. A job that exists is left as it is, whatever the statement.
CREATE TRIGGER IF NOT EXISTS portfolio_view_jobs_no_replace
  BEFORE INSERT ON portfolio_view_jobs
  WHEN EXISTS (SELECT 1 FROM portfolio_view_jobs WHERE job_id = NEW.job_id)
BEGIN
  SELECT RAISE(IGNORE);
END;
CREATE TRIGGER IF NOT EXISTS portfolio_views_chain
  BEFORE INSERT ON portfolio_views
  WHEN EXISTS (SELECT 1 FROM portfolio_views WHERE job_id = NEW.job_id AND view_hash = NEW.view_hash)
    OR NEW.seq <> (SELECT COALESCE(MAX(seq), 0) + 1 FROM portfolio_views WHERE job_id = NEW.job_id)
    OR NEW.supersedes IS NOT (SELECT view_hash FROM portfolio_views WHERE job_id = NEW.job_id AND seq = NEW.seq - 1)
BEGIN
  SELECT RAISE(ABORT, 'portfolio_view_stale');
END;
