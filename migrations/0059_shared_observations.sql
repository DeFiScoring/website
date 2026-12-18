-- 0059 · Shared observation jobs, subscription index, observations and
-- per-book projections (#848). Slot claimed by DFS-20261218-S07 on #200
-- (issuecomment-7826236168). Additive only.
--
-- The D1 home for worker/lib/shared-observation.js, written by
-- worker/lib/shared-observation-store-d1.js. Reads 0056 membership through
-- that store; no existing table is altered.
--
-- shared_observation_jobs  one public read per (source, network, address,
--   filter). It has no tenant, book, rule or payer column: a shared fetch
--   cannot carry one subscriber's rights or charges to another. `lane`
--   (risk_alert | background) and the due/lease columns drive the scheduler.
--   A job with no subscriber is deactivated, never deleted, because its
--   observations are kept as evidence.
-- shared_observation_subscriptions  the membership-aware index: one row per
--   (job, book), with the membership version it was derived from.
-- shared_observations  public outcomes, append-only, one row per (job, kind,
--   height, content), deduplicated on a non-null key. Not keyed to any book, so unlinking or deleting a book
--   leaves the evidence in place.
-- shared_observation_projections  one isolated evaluation per (observation,
--   book): the alerts, the AI run request (charged to that book's own payer
--   only) or why it was skipped or dropped. Deleting the book deletes them.

CREATE TABLE IF NOT EXISTS shared_observation_jobs (
  job_id          TEXT    PRIMARY KEY CHECK (job_id GLOB 'obs_*'),
  source          TEXT    NOT NULL CHECK (length(source) > 0),
  network         TEXT    NOT NULL CHECK (network GLOB 'eip155:[0-9]*'),
  address         TEXT    NOT NULL CHECK (address GLOB '0x*' AND address = lower(address) AND length(address) = 42),
  filter          TEXT    NOT NULL CHECK (length(filter) > 0),
  lane            TEXT    NOT NULL CHECK (lane IN ('risk_alert', 'background')),
  active          INTEGER NOT NULL CHECK (active IN (0, 1)),
  interval_ms     INTEGER NOT NULL CHECK (interval_ms > 0),
  next_due_at     INTEGER NOT NULL,
  lease_until     INTEGER,
  attempts        INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_attempt_at INTEGER,
  last_success_at INTEGER,
  last_height     INTEGER,
  created_at      INTEGER NOT NULL,
  UNIQUE (source, network, address, filter)
);
CREATE INDEX IF NOT EXISTS idx_shared_jobs_due ON shared_observation_jobs (active, lane, next_due_at);

CREATE TABLE IF NOT EXISTS shared_observation_subscriptions (
  job_id             TEXT    NOT NULL REFERENCES shared_observation_jobs(job_id),
  portfolio_id       TEXT    NOT NULL REFERENCES portfolios(id) ON DELETE CASCADE,
  user_id            TEXT    NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  account_id         TEXT    NOT NULL CHECK (account_id GLOB 'eip155:[0-9]*:0x*'),
  membership_version INTEGER NOT NULL CHECK (membership_version >= 0),
  alerting           INTEGER NOT NULL CHECK (alerting IN (0, 1)),
  created_at         INTEGER NOT NULL,
  PRIMARY KEY (job_id, portfolio_id)
);
CREATE INDEX IF NOT EXISTS idx_shared_subs_book ON shared_observation_subscriptions (portfolio_id);

CREATE TABLE IF NOT EXISTS shared_observations (
  obs_id        TEXT    PRIMARY KEY CHECK (obs_id GLOB 'sob_*'),
  job_id        TEXT    NOT NULL REFERENCES shared_observation_jobs(job_id),
  kind          TEXT    NOT NULL CHECK (kind IN ('chain_read', 'community', 'interruption')),
  height        INTEGER,
  observed_at   INTEGER NOT NULL,
  value_json    TEXT    NOT NULL CHECK (json_valid(value_json)),
  content_hash  TEXT    NOT NULL,
  partial       INTEGER NOT NULL DEFAULT 0 CHECK (partial IN (0, 1)),
  dedupe_key    TEXT    NOT NULL,            -- kind|height|content_hash; never NULL, so replays collide
  recorded_at   INTEGER NOT NULL,
  UNIQUE (job_id, dedupe_key)
);
CREATE INDEX IF NOT EXISTS idx_shared_obs_job ON shared_observations (job_id, observed_at);
CREATE TRIGGER IF NOT EXISTS shared_observations_no_update
  BEFORE UPDATE ON shared_observations
BEGIN
  SELECT RAISE(ABORT, 'shared_observations is append-only');
END;
CREATE TRIGGER IF NOT EXISTS shared_observations_no_delete
  BEFORE DELETE ON shared_observations
BEGIN
  SELECT RAISE(ABORT, 'shared_observations are kept as evidence');
END;

CREATE TABLE IF NOT EXISTS shared_observation_projections (
  obs_id             TEXT    NOT NULL REFERENCES shared_observations(obs_id),
  portfolio_id       TEXT    NOT NULL REFERENCES portfolios(id) ON DELETE CASCADE,
  user_id            TEXT    NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  membership_version INTEGER NOT NULL,
  outcome            TEXT    NOT NULL CHECK (outcome IN ('projected', 'dropped')),
  dropped_reason     TEXT,
  alerts_json        TEXT    NOT NULL CHECK (json_valid(alerts_json) AND json_type(alerts_json) = 'array'),
  ai_run_json        TEXT    CHECK (ai_run_json IS NULL OR json_valid(ai_run_json)),
  ai_skipped         TEXT,
  projected_at       INTEGER NOT NULL,
  PRIMARY KEY (obs_id, portfolio_id),
  CHECK ((outcome = 'dropped') = (dropped_reason IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_shared_proj_book ON shared_observation_projections (portfolio_id, projected_at);
