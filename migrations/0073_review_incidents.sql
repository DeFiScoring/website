-- 0073 · Reviewer incidents (#232). Slot claimed on #200.
--
-- The D1 home for the incidents of worker/lib/incidents.js. Their history goes
-- into review_queue_history (0053) under ref "incident:<id>", so reviewers have
-- one append-only hash chain, as worker/lib/reviewer-store.js describes.
--
-- An event belongs to one incident and is stored once: its id is derived from
-- what caused it, so a repeated scan adds nothing. Events can be neither
-- changed nor deleted, and incidents are never deleted.
--
-- Additive: nothing reads or writes these tables unless
-- REVIEW_INCIDENTS_ENABLED is "true".

CREATE TABLE IF NOT EXISTS review_incidents (
  id                     TEXT    PRIMARY KEY CHECK (id GLOB 'inc_*'),
  subject_type           TEXT    NOT NULL,
  subject_id             TEXT    NOT NULL CHECK (length(subject_id) > 0),
  class                  TEXT,
  kind                   TEXT    NOT NULL CHECK (kind IN ('rating', 'coverage', 'override')),
  rating_change_asserted INTEGER NOT NULL CHECK (rating_change_asserted IN (0, 1)),
  severity               TEXT    NOT NULL CHECK (severity IN ('info', 'warning', 'critical')),
  status                 TEXT    NOT NULL CHECK (status IN ('open', 'acknowledged', 'dispositioned', 'reopened')),
  opened_at              INTEGER NOT NULL,
  last_event_at          INTEGER NOT NULL CHECK (last_event_at >= opened_at),
  event_count            INTEGER NOT NULL CHECK (event_count >= 1),
  attribution_status     TEXT    CHECK (attribution_status IS NULL OR attribution_status IN ('complete', 'partial', 'unavailable')),
  assignee               TEXT,
  version                INTEGER NOT NULL CHECK (version >= 1),
  -- { snapshots { before, after }, attribution, evidence_diff } as recorded
  detail_json            TEXT    NOT NULL CHECK (json_valid(detail_json) AND json_type(detail_json) = 'object'),
  -- Only an incident with a rating event may say that a rating changed.
  CHECK ((rating_change_asserted = 1) = (kind = 'rating'))
);
CREATE INDEX IF NOT EXISTS review_incidents_by_subject ON review_incidents (subject_id, last_event_at);
CREATE INDEX IF NOT EXISTS review_incidents_by_status ON review_incidents (status, opened_at);

CREATE TABLE IF NOT EXISTS review_incident_events (
  id           TEXT    PRIMARY KEY,
  incident_id  TEXT    NOT NULL REFERENCES review_incidents(id),
  type         TEXT    NOT NULL CHECK (type IN ('rating_changed', 'coverage_lost', 'coverage_restored', 'override_expired')),
  at           INTEGER NOT NULL,
  event_json   TEXT    NOT NULL CHECK (json_valid(event_json))
);
CREATE INDEX IF NOT EXISTS review_incident_events_by_incident ON review_incident_events (incident_id, at);

-- How far each published cohort has been read.
CREATE TABLE IF NOT EXISTS review_incident_cursors (
  cohort_id   TEXT    PRIMARY KEY,
  event_id    INTEGER NOT NULL,           -- risk_snapshot_pointer_events.event_id
  updated_at  INTEGER NOT NULL
);

CREATE TRIGGER IF NOT EXISTS review_incidents_no_delete
  BEFORE DELETE ON review_incidents
BEGIN SELECT RAISE(ABORT, 'review_incidents are never deleted'); END;
-- INSERT OR REPLACE deletes the old row without the delete trigger.
CREATE TRIGGER IF NOT EXISTS review_incidents_no_replace
  BEFORE INSERT ON review_incidents WHEN EXISTS (SELECT 1 FROM review_incidents WHERE id = NEW.id)
BEGIN SELECT RAISE(ABORT, 'review_incidents: the id exists'); END;
-- A change moves the version by one, and never moves an incident to another subject.
CREATE TRIGGER IF NOT EXISTS review_incidents_versioned
  BEFORE UPDATE ON review_incidents
  WHEN NEW.version IS NOT OLD.version + 1 OR NEW.id IS NOT OLD.id OR NEW.subject_id IS NOT OLD.subject_id
    OR NEW.subject_type IS NOT OLD.subject_type OR NEW.opened_at IS NOT OLD.opened_at
BEGIN SELECT RAISE(ABORT, 'review_incidents: one version at a time, same subject'); END;
CREATE TRIGGER IF NOT EXISTS review_incident_events_no_update
  BEFORE UPDATE ON review_incident_events
BEGIN SELECT RAISE(ABORT, 'review_incident_events is append-only'); END;
CREATE TRIGGER IF NOT EXISTS review_incident_events_no_delete
  BEFORE DELETE ON review_incident_events
BEGIN SELECT RAISE(ABORT, 'review_incident_events is append-only'); END;
CREATE TRIGGER IF NOT EXISTS review_incident_events_no_replace
  BEFORE INSERT ON review_incident_events WHEN EXISTS (SELECT 1 FROM review_incident_events WHERE id = NEW.id)
BEGIN SELECT RAISE(ABORT, 'review_incident_events: the id exists'); END;
