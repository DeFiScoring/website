-- PROPOSED schema for #507 (external loss events and the versioned taxonomy).
-- Not a migration: no slot has been allocated. The #200 integrator assigns
-- the slot; until then test/loss-events.mjs applies this file on top of every
-- landed migration in the node:sqlite D1 shim.
-- Contract: docs/data-contracts/loss-events.md v1.0.0.
-- Names: every table starts with external_loss_event; none uses the #232
-- 'incident' names or the S14 review-queue tables. Append-only: an event is
-- changed by recording a new revision; retracted events are kept.

CREATE TABLE IF NOT EXISTS external_loss_event_taxonomy (
  taxonomy_version TEXT NOT NULL,
  term_type        TEXT NOT NULL CHECK (term_type IN ('event_kind','root_cause')),
  term             TEXT NOT NULL,
  definition       TEXT NOT NULL,
  added_at         TEXT NOT NULL,
  PRIMARY KEY (taxonomy_version, term_type, term)
);
CREATE TRIGGER IF NOT EXISTS trg_external_loss_event_taxonomy_no_delete BEFORE DELETE ON external_loss_event_taxonomy
BEGIN SELECT RAISE(ABORT, 'external_loss_event_taxonomy: additive only'); END;
CREATE TRIGGER IF NOT EXISTS trg_external_loss_event_taxonomy_no_update BEFORE UPDATE ON external_loss_event_taxonomy
BEGIN SELECT RAISE(ABORT, 'external_loss_event_taxonomy: additive only'); END;

CREATE TABLE IF NOT EXISTS external_loss_events (
  event_id           TEXT    NOT NULL CHECK (event_id GLOB 'ele_[0-7][0-9a-hjkmnp-tv-z]*' AND length(event_id) = 30),
  revision           INTEGER NOT NULL CHECK (revision >= 1),
  taxonomy_version   TEXT    NOT NULL,
  event_kind         TEXT    NOT NULL,
  root_cause         TEXT    NOT NULL,
  state              TEXT    NOT NULL CHECK (state IN ('reported','corroborated','disputed','retracted')),
  first_seen_at      TEXT    NOT NULL,
  confirmed_at       TEXT    NOT NULL,                  -- ISO-8601 | 'unknown'
  resolved_at        TEXT    NOT NULL,                  -- ISO-8601 | 'not_resolved' | 'unknown'
  loss_channel       TEXT    NOT NULL CHECK (loss_channel IN ('funds_taken','funds_locked','bad_debt','value_impairment','unknown')),
  recovery_state     TEXT    NOT NULL CHECK (recovery_state IN ('value','none','unknown')),
  recovery_amount    TEXT,
  recovery_currency  TEXT,
  recovery_source_ref TEXT,
  remediation_status TEXT    NOT NULL CHECK (remediation_status IN ('not_started','in_progress','completed','unknown')),
  reviewer           TEXT    NOT NULL CHECK (length(reviewer) > 0),
  reviewed_at        TEXT    NOT NULL,
  review_by          TEXT    NOT NULL,
  recorded_at        INTEGER NOT NULL,                  -- unix ms UTC: ledger time used by as-of queries
  recorded_by        TEXT    NOT NULL,
  PRIMARY KEY (event_id, revision),
  CHECK ((recovery_state = 'value') = (recovery_amount IS NOT NULL AND recovery_currency IS NOT NULL AND recovery_source_ref IS NOT NULL))
);
-- event_kind and root_cause must be terms of the record's taxonomy version.
CREATE TRIGGER IF NOT EXISTS trg_external_loss_events_taxonomy BEFORE INSERT ON external_loss_events
WHEN NOT EXISTS (SELECT 1 FROM external_loss_event_taxonomy WHERE taxonomy_version = NEW.taxonomy_version AND term_type = 'event_kind' AND term = NEW.event_kind)
  OR NOT EXISTS (SELECT 1 FROM external_loss_event_taxonomy WHERE taxonomy_version = NEW.taxonomy_version AND term_type = 'root_cause' AND term = NEW.root_cause)
BEGIN SELECT RAISE(ABORT, 'external_loss_events: event_kind and root_cause must be taxonomy terms'); END;
CREATE INDEX IF NOT EXISTS idx_external_loss_events_asof ON external_loss_events (event_id, recorded_at);
CREATE TRIGGER IF NOT EXISTS trg_external_loss_events_no_delete BEFORE DELETE ON external_loss_events
BEGIN SELECT RAISE(ABORT, 'external_loss_events: append-only; retract with a new revision'); END;
CREATE TRIGGER IF NOT EXISTS trg_external_loss_events_no_update BEFORE UPDATE ON external_loss_events
BEGIN SELECT RAISE(ABORT, 'external_loss_events: append-only; retract with a new revision'); END;

CREATE TABLE IF NOT EXISTS external_loss_event_subjects (
  event_id   TEXT    NOT NULL,
  revision   INTEGER NOT NULL,
  subject_id TEXT    NOT NULL CHECK (length(subject_id) = 30 AND (subject_id GLOB 'ast_*' OR subject_id GLOB 'dep_*' OR subject_id GLOB 'prt_*' OR subject_id GLOB 'ent_*' OR subject_id GLOB 'col_*')),
  role       TEXT    NOT NULL CHECK (role IN ('origin','affected','dependency')),
  PRIMARY KEY (event_id, revision, subject_id, role),
  FOREIGN KEY (event_id, revision) REFERENCES external_loss_events (event_id, revision)
);
CREATE INDEX IF NOT EXISTS idx_external_loss_event_subjects_subject ON external_loss_event_subjects (subject_id, role);

CREATE TABLE IF NOT EXISTS external_loss_event_sources (
  event_id          TEXT    NOT NULL,
  revision          INTEGER NOT NULL,
  seq               INTEGER NOT NULL,
  kind              TEXT    NOT NULL CHECK (kind IN ('source','loss_estimate','timeline')),
  role              TEXT    CHECK (role IS NULL OR role IN ('evidence','pointer')),
  source_ref        TEXT    NOT NULL CHECK (length(source_ref) > 0),
  at                TEXT,                                -- timeline entries
  description       TEXT,                                -- timeline entries
  loss_state        TEXT    CHECK (loss_state IS NULL OR loss_state IN ('estimated','single_source','unknown')),
  loss_low          TEXT,
  loss_high         TEXT,
  loss_currency     TEXT,
  loss_method       TEXT    CHECK (loss_method IS NULL OR loss_method IN ('onchain_trace','issuer_postmortem','third_party_estimate')),
  source_confidence TEXT    CHECK (source_confidence IS NULL OR source_confidence IN ('onchain_reconciled','issuer_statement','third_party_report')),
  PRIMARY KEY (event_id, revision, seq),
  FOREIGN KEY (event_id, revision) REFERENCES external_loss_events (event_id, revision),
  CHECK (kind <> 'source' OR role IS NOT NULL),
  CHECK (kind <> 'timeline' OR (at IS NOT NULL AND description IS NOT NULL)),
  -- a loss figure is never stored without method and source confidence
  CHECK (kind <> 'loss_estimate' OR loss_state = 'unknown' OR (loss_low IS NOT NULL AND loss_high IS NOT NULL
         AND loss_currency IS NOT NULL AND loss_method IS NOT NULL AND source_confidence IS NOT NULL)),
  CHECK (loss_low IS NULL OR kind = 'loss_estimate')
);

CREATE TABLE IF NOT EXISTS external_loss_event_reviews (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  subject_id        TEXT    NOT NULL CHECK (length(subject_id) = 30 AND (subject_id GLOB 'ast_*' OR subject_id GLOB 'dep_*' OR subject_id GLOB 'prt_*' OR subject_id GLOB 'ent_*' OR subject_id GLOB 'col_*')),
  taxonomy_version  TEXT    NOT NULL,
  reviewer          TEXT    NOT NULL CHECK (length(reviewer) > 0),
  reviewed_at       TEXT    NOT NULL,
  review_by         TEXT    NOT NULL,
  sources_searched  TEXT    NOT NULL CHECK (json_valid(sources_searched) AND json_array_length(sources_searched) > 0),
  recorded_at       INTEGER NOT NULL,
  recorded_by       TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_external_loss_event_reviews_subject ON external_loss_event_reviews (subject_id, recorded_at);
CREATE TRIGGER IF NOT EXISTS trg_external_loss_event_reviews_no_delete BEFORE DELETE ON external_loss_event_reviews
BEGIN SELECT RAISE(ABORT, 'external_loss_event_reviews: append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_external_loss_event_reviews_no_update BEFORE UPDATE ON external_loss_event_reviews
BEGIN SELECT RAISE(ABORT, 'external_loss_event_reviews: append-only'); END;

CREATE TRIGGER IF NOT EXISTS trg_external_loss_event_subjects_no_delete BEFORE DELETE ON external_loss_event_subjects
BEGIN SELECT RAISE(ABORT, 'external_loss_event_subjects: append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_external_loss_event_subjects_no_update BEFORE UPDATE ON external_loss_event_subjects
BEGIN SELECT RAISE(ABORT, 'external_loss_event_subjects: append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_external_loss_event_sources_no_delete BEFORE DELETE ON external_loss_event_sources
BEGIN SELECT RAISE(ABORT, 'external_loss_event_sources: append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_external_loss_event_sources_no_update BEFORE UPDATE ON external_loss_event_sources
BEGIN SELECT RAISE(ABORT, 'external_loss_event_sources: append-only'); END;
