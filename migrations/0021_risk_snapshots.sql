-- 0021 · Published risk snapshots (#179). Slot requested on #200; renamed before review if reallocated.
--
-- A snapshot row is written only after its items are built and validated, in
-- the same batch as its items and the pointer event that makes it current, so
-- no partial snapshot is ever readable. Failed runs are recorded (state
-- 'failed', no items) and never become current. Everything is append-only:
-- a correction is a new snapshot with `revision_of`; "superseded" is derived
-- from the existence of that revision, never written onto the original.

CREATE TABLE IF NOT EXISTS risk_snapshots (
  snapshot_id        TEXT PRIMARY KEY CHECK (length(snapshot_id) = 64),
  cohort_id          TEXT NOT NULL,
  as_of              TEXT NOT NULL,
  published_at       TEXT NOT NULL,
  state              TEXT NOT NULL CHECK (state IN ('published','failed')),
  model_versions_json TEXT NOT NULL,                    -- version ids used
  content_hash       TEXT NOT NULL CHECK (length(content_hash) = 64),
  predecessor_id     TEXT REFERENCES risk_snapshots(snapshot_id),
  revision_of        TEXT REFERENCES risk_snapshots(snapshot_id),
  revision_reason    TEXT,
  coverage_json      TEXT NOT NULL,                     -- {subjects, rated, partially_assessed, withheld, not_applicable, reasons:{code:n}}
  failure_json       TEXT,
  CHECK ((state = 'failed') = (failure_json IS NOT NULL)),
  CHECK ((revision_of IS NULL) = (revision_reason IS NULL))
);
CREATE INDEX IF NOT EXISTS risk_snapshots_by_cohort ON risk_snapshots (cohort_id, published_at);

CREATE TABLE IF NOT EXISTS risk_snapshot_items (
  snapshot_id     TEXT NOT NULL REFERENCES risk_snapshots(snapshot_id),
  subject_type    TEXT NOT NULL,
  subject_id      TEXT NOT NULL,
  evaluation_id   TEXT REFERENCES model_evaluations(evaluation_id),
  version_id      TEXT NOT NULL REFERENCES model_versions(version_id),
  as_of           TEXT NOT NULL,
  state           TEXT NOT NULL CHECK (state IN ('rated','partially_assessed','withheld','pending_review','not_applicable')),
  item_json       TEXT NOT NULL,                        -- overall, dimensions, reasons, confidence, coverage
  evidence_json   TEXT NOT NULL,                        -- evidence links (#184); at least one per item
  item_hash       TEXT NOT NULL CHECK (length(item_hash) = 64),
  PRIMARY KEY (snapshot_id, subject_type, subject_id),
  CHECK (state NOT IN ('rated','partially_assessed') OR evaluation_id IS NOT NULL),
  CHECK (json_array_length(evidence_json) >= 1)
);

-- Which snapshot is current for a cohort: the latest event wins.
CREATE TABLE IF NOT EXISTS risk_snapshot_pointer_events (
  event_id     INTEGER PRIMARY KEY AUTOINCREMENT,
  cohort_id    TEXT NOT NULL,
  snapshot_id  TEXT NOT NULL REFERENCES risk_snapshots(snapshot_id),
  at           TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS risk_snapshot_pointer_by_cohort ON risk_snapshot_pointer_events (cohort_id, event_id);

CREATE TRIGGER IF NOT EXISTS risk_snapshot_pointer_only_published
BEFORE INSERT ON risk_snapshot_pointer_events
WHEN (SELECT state FROM risk_snapshots WHERE snapshot_id = NEW.snapshot_id) IS NOT 'published'
  OR (SELECT cohort_id FROM risk_snapshots WHERE snapshot_id = NEW.snapshot_id) IS NOT NEW.cohort_id
  OR (SELECT COUNT(*) FROM risk_snapshot_items WHERE snapshot_id = NEW.snapshot_id) = 0
BEGIN SELECT RAISE(ABORT, 'risk_snapshot_pointer_events: only a published snapshot of this cohort with items can become current'); END;

CREATE TRIGGER IF NOT EXISTS risk_snapshot_items_only_into_published
BEFORE INSERT ON risk_snapshot_items
WHEN (SELECT state FROM risk_snapshots WHERE snapshot_id = NEW.snapshot_id) IS NOT 'published'
BEGIN SELECT RAISE(ABORT, 'risk_snapshot_items: items belong to a published snapshot'); END;

CREATE TRIGGER IF NOT EXISTS risk_snapshots_no_update BEFORE UPDATE ON risk_snapshots BEGIN SELECT RAISE(ABORT, 'risk_snapshots: immutable'); END;
CREATE TRIGGER IF NOT EXISTS risk_snapshots_no_delete BEFORE DELETE ON risk_snapshots BEGIN SELECT RAISE(ABORT, 'risk_snapshots: immutable'); END;
CREATE TRIGGER IF NOT EXISTS risk_snapshot_items_no_update BEFORE UPDATE ON risk_snapshot_items BEGIN SELECT RAISE(ABORT, 'risk_snapshot_items: immutable'); END;
CREATE TRIGGER IF NOT EXISTS risk_snapshot_items_no_delete BEFORE DELETE ON risk_snapshot_items BEGIN SELECT RAISE(ABORT, 'risk_snapshot_items: immutable'); END;
CREATE TRIGGER IF NOT EXISTS risk_snapshot_pointer_no_update BEFORE UPDATE ON risk_snapshot_pointer_events BEGIN SELECT RAISE(ABORT, 'risk_snapshot_pointer_events: append-only'); END;
CREATE TRIGGER IF NOT EXISTS risk_snapshot_pointer_no_delete BEFORE DELETE ON risk_snapshot_pointer_events BEGIN SELECT RAISE(ABORT, 'risk_snapshot_pointer_events: append-only'); END;
