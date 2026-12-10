-- Rank snapshots (#165): frozen, replayable capitalization ranks.
--
-- A snapshot is one cohort ranked at one declared time. The header records
-- the time, the observation-age cut-off, the tie policy, every policy version
-- and the universe denominator; one row exists per catalogued subject in the
-- cohort, whether ranked or not. Once a header leaves 'building' its content
-- is frozen: rows can no longer be inserted, nothing can be deleted, and the
-- only header changes allowed are the lifecycle moves published -> superseded
-- or restated, plus setting superseded_by once. A correction is a new
-- revision that names the original in `supersedes`.
--
-- Additive only. Rollback: stop building; published snapshots stay readable.

CREATE TABLE IF NOT EXISTS rank_snapshots (
  snapshot_id              TEXT PRIMARY KEY,
  cohort_id                TEXT NOT NULL,
  revision                 INTEGER NOT NULL CHECK (revision >= 1),
  snapshot_at              TEXT NOT NULL,            -- ISO-8601 UTC, the declared as-of
  measure                  TEXT NOT NULL,            -- e.g. circulating_market_cap_usd
  max_observation_age_s    INTEGER NOT NULL CHECK (max_observation_age_s > 0),
  tie_policy               TEXT NOT NULL CHECK (json_valid(tie_policy)),
  inclusion_policy_version TEXT NOT NULL,
  source_policy_version    TEXT NOT NULL,
  netting_policy_version   TEXT NOT NULL,
  arithmetic_version       TEXT NOT NULL,
  builder_version          TEXT NOT NULL,
  n_catalogued             INTEGER NOT NULL CHECK (n_catalogued >= 0),
  n_eligible               INTEGER NOT NULL CHECK (n_eligible >= 0),
  n_ranked                 INTEGER NOT NULL CHECK (n_ranked >= 0),
  n_withheld               INTEGER NOT NULL CHECK (n_withheld >= 0),
  n_excluded               INTEGER NOT NULL CHECK (n_excluded >= 0),
  n_pending                INTEGER NOT NULL CHECK (n_pending >= 0),
  coverage                 TEXT CHECK (coverage IS NULL OR json_valid(coverage)), -- #167
  content_hash             TEXT NOT NULL CHECK (length(content_hash) = 64),
  status                   TEXT NOT NULL CHECK (status IN
                             ('building', 'incomplete', 'published', 'superseded', 'restated', 'failed')),
  incomplete_reason        TEXT,
  supersedes               TEXT REFERENCES rank_snapshots(snapshot_id),
  superseded_by            TEXT REFERENCES rank_snapshots(snapshot_id),
  restatement_note         TEXT,
  created_at               TEXT NOT NULL,
  published_at             TEXT,
  UNIQUE (cohort_id, snapshot_at, revision),
  CHECK (n_catalogued = n_ranked + n_withheld + n_excluded + n_pending),
  CHECK (n_eligible = n_ranked + n_withheld),
  CHECK ((revision = 1) = (supersedes IS NULL)),
  CHECK (supersedes IS NULL OR restatement_note IS NOT NULL),
  CHECK ((status = 'published' OR status = 'superseded' OR status = 'restated') = (published_at IS NOT NULL)),
  CHECK ((status = 'incomplete') = (incomplete_reason IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS idx_rank_snapshots_current
  ON rank_snapshots (cohort_id, status, snapshot_at);

CREATE TABLE IF NOT EXISTS rank_snapshot_rows (
  snapshot_id   TEXT NOT NULL REFERENCES rank_snapshots(snapshot_id),
  subject_type  TEXT NOT NULL,                       -- #156 subject reference
  subject_id    TEXT NOT NULL,
  row_status    TEXT NOT NULL CHECK (row_status IN ('ranked', 'withheld', 'excluded', 'tombstoned', 'pending')),
  rank          INTEGER CHECK (rank IS NULL OR rank >= 1),
  reason        TEXT,
  cap_status    TEXT,                                -- cap-math CAP_STATUS, NULL when not computed
  cap_value     TEXT,                                -- published value, OUTPUT_SCALE decimals
  cap_exact     TEXT,
  inputs        TEXT NOT NULL CHECK (json_valid(inputs)),  -- observation references used
  PRIMARY KEY (snapshot_id, subject_type, subject_id),
  UNIQUE (snapshot_id, rank),
  -- A rank exists exactly when the row is ranked, and only on a computed cap.
  CHECK ((rank IS NOT NULL) = (row_status = 'ranked')),
  CHECK (rank IS NULL OR cap_status = 'computed'),
  CHECK ((row_status = 'ranked') = (reason IS NULL))
);

-- Rows are written once, while their header is building.
CREATE TRIGGER IF NOT EXISTS trg_rank_rows_insert_building
BEFORE INSERT ON rank_snapshot_rows
WHEN (SELECT status FROM rank_snapshots WHERE snapshot_id = NEW.snapshot_id) IS NOT 'building'
BEGIN
  SELECT RAISE(ABORT, 'rank_snapshot_rows: header is not building');
END;

CREATE TRIGGER IF NOT EXISTS trg_rank_rows_no_update
BEFORE UPDATE ON rank_snapshot_rows
BEGIN
  SELECT RAISE(ABORT, 'rank_snapshot_rows: rows are immutable');
END;

CREATE TRIGGER IF NOT EXISTS trg_rank_rows_no_delete
BEFORE DELETE ON rank_snapshot_rows
BEGIN
  SELECT RAISE(ABORT, 'rank_snapshot_rows: rows are immutable');
END;

CREATE TRIGGER IF NOT EXISTS trg_rank_snapshots_no_delete
BEFORE DELETE ON rank_snapshots
BEGIN
  SELECT RAISE(ABORT, 'rank_snapshots: snapshots are never deleted; supersede instead');
END;

-- Lifecycle: building -> published | incomplete | failed;
-- published -> superseded | restated; superseded -> restated.
CREATE TRIGGER IF NOT EXISTS trg_rank_snapshots_transition
BEFORE UPDATE OF status ON rank_snapshots
WHEN NEW.status IS NOT OLD.status AND NOT (
  (OLD.status = 'building'   AND NEW.status IN ('published', 'incomplete', 'failed')) OR
  (OLD.status = 'published'  AND NEW.status IN ('superseded', 'restated')) OR
  (OLD.status = 'superseded' AND NEW.status = 'restated')
)
BEGIN
  SELECT RAISE(ABORT, 'rank_snapshots: invalid status transition');
END;

-- Once out of 'building', content is frozen: only status, superseded_by
-- (set once) and published_at (set with publication) may change.
CREATE TRIGGER IF NOT EXISTS trg_rank_snapshots_frozen
BEFORE UPDATE ON rank_snapshots
WHEN OLD.status IS NOT 'building' AND (
  NEW.snapshot_id IS NOT OLD.snapshot_id OR NEW.cohort_id IS NOT OLD.cohort_id OR
  NEW.revision IS NOT OLD.revision OR NEW.snapshot_at IS NOT OLD.snapshot_at OR
  NEW.measure IS NOT OLD.measure OR NEW.max_observation_age_s IS NOT OLD.max_observation_age_s OR
  NEW.tie_policy IS NOT OLD.tie_policy OR
  NEW.inclusion_policy_version IS NOT OLD.inclusion_policy_version OR
  NEW.source_policy_version IS NOT OLD.source_policy_version OR
  NEW.netting_policy_version IS NOT OLD.netting_policy_version OR
  NEW.arithmetic_version IS NOT OLD.arithmetic_version OR
  NEW.builder_version IS NOT OLD.builder_version OR
  NEW.n_catalogued IS NOT OLD.n_catalogued OR NEW.n_eligible IS NOT OLD.n_eligible OR
  NEW.n_ranked IS NOT OLD.n_ranked OR NEW.n_withheld IS NOT OLD.n_withheld OR
  NEW.n_excluded IS NOT OLD.n_excluded OR NEW.n_pending IS NOT OLD.n_pending OR
  NEW.coverage IS NOT OLD.coverage OR NEW.content_hash IS NOT OLD.content_hash OR
  NEW.incomplete_reason IS NOT OLD.incomplete_reason OR
  NEW.supersedes IS NOT OLD.supersedes OR
  NEW.restatement_note IS NOT OLD.restatement_note OR
  NEW.created_at IS NOT OLD.created_at OR NEW.published_at IS NOT OLD.published_at OR
  (OLD.superseded_by IS NOT NULL AND NEW.superseded_by IS NOT OLD.superseded_by)
)
BEGIN
  SELECT RAISE(ABORT, 'rank_snapshots: snapshot is frozen');
END;
