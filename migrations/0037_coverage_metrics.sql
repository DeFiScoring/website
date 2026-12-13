-- 0037_coverage_metrics.sql — coverage beside every rank snapshot (#167).
-- Slot 0037 reserved for session 04 in the #200 ledger (00:32 allocation).
--
-- One row per snapshot × chain × metric. chain '*' is the cohort as a whole.
-- Numerator and denominator are stored, never only a ratio. Rows are written
-- once for a published snapshot and are immutable with it: a restated
-- snapshot is a new snapshot id with its own rows.
CREATE TABLE IF NOT EXISTS coverage_metrics (
  snapshot_id       TEXT NOT NULL REFERENCES rank_snapshots(snapshot_id),
  cohort_id         TEXT NOT NULL,
  snapshot_at       TEXT NOT NULL,                     -- copied from the header, for series reads
  chain             TEXT NOT NULL,                     -- CAIP-2 chain id, or '*'
  metric            TEXT NOT NULL CHECK (metric IN ('entity', 'entity_catalogued', 'cap_weighted')),
  status            TEXT NOT NULL CHECK (status IN ('computed', 'not-available', 'partial-reference', 'stale-reference', 'not-applicable')),
  numerator         TEXT,                              -- count, or USD decimal string
  denominator       TEXT,                              -- count, or the reference total
  ratio             TEXT,                              -- exact decimal, 6 dp floor; may exceed 1 (partial-reference)
  reason            TEXT,
  reference_source  TEXT,                              -- cap_weighted: who stated the total
  reference_as_of   TEXT,
  reference_licence TEXT,
  remainder         TEXT CHECK (remainder IS NULL OR json_valid(remainder)), -- uncovered, by reason code
  rules_version     TEXT NOT NULL,
  recorded_at       TEXT NOT NULL,
  PRIMARY KEY (snapshot_id, chain, metric),
  CHECK ((status = 'computed' OR status IN ('partial-reference', 'stale-reference')) = (ratio IS NOT NULL)),
  CHECK (status IN ('computed', 'partial-reference', 'stale-reference') OR reason IS NOT NULL),
  CHECK (metric <> 'cap_weighted' OR ratio IS NULL OR (reference_source IS NOT NULL AND reference_as_of IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_coverage_metrics_series ON coverage_metrics (cohort_id, chain, metric, snapshot_at);

CREATE TRIGGER IF NOT EXISTS trg_coverage_metrics_no_update BEFORE UPDATE ON coverage_metrics
BEGIN SELECT RAISE(ABORT, 'coverage_metrics is immutable with its snapshot'); END;
CREATE TRIGGER IF NOT EXISTS trg_coverage_metrics_no_delete BEFORE DELETE ON coverage_metrics
BEGIN SELECT RAISE(ABORT, 'coverage_metrics is immutable with its snapshot'); END;
-- Only for a published (or later restated/superseded) snapshot.
CREATE TRIGGER IF NOT EXISTS trg_coverage_metrics_published BEFORE INSERT ON coverage_metrics
WHEN (SELECT status FROM rank_snapshots WHERE snapshot_id = NEW.snapshot_id) NOT IN ('published', 'restated', 'superseded')
  OR (SELECT status FROM rank_snapshots WHERE snapshot_id = NEW.snapshot_id) IS NULL
BEGIN SELECT RAISE(ABORT, 'coverage_metrics: snapshot is not published'); END;
