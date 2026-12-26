-- 0052: external loss events and the versioned taxonomy (#507).
-- Slot allocated on #200 (ledger entry in docs/contract-index.json).
-- Contract: docs/data-contracts/loss-events.md, section 12. The store is
-- worker/lib/loss-events-d1.js.
--
-- Additive only: five new tables, all named external_loss_event*. None uses
-- the #232 'incident' names or the review-queue tables. Append-only: an event
-- changes by a new revision, and a retracted event is kept. The rows written
-- here are the taxonomy version 1 vocabulary, equal to EVENT_KINDS and
-- ROOT_CAUSES in worker/lib/loss-events.js; no event or review is included.

CREATE TABLE IF NOT EXISTS external_loss_event_taxonomy (
  taxonomy_version TEXT NOT NULL,
  term_type        TEXT NOT NULL CHECK (term_type IN ('event_kind','root_cause')),
  term             TEXT NOT NULL,
  definition       TEXT NOT NULL,
  added_at         TEXT NOT NULL,
  PRIMARY KEY (taxonomy_version, term_type, term)
);
CREATE TRIGGER IF NOT EXISTS trg_external_loss_event_taxonomy_no_redefine BEFORE INSERT ON external_loss_event_taxonomy
WHEN EXISTS (SELECT 1 FROM external_loss_event_taxonomy WHERE taxonomy_version = NEW.taxonomy_version AND term_type = NEW.term_type
    AND term = NEW.term AND (definition <> NEW.definition OR added_at <> NEW.added_at))
BEGIN SELECT RAISE(ABORT, 'external_loss_event_taxonomy: a term is never redefined'); END;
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
  change_reason      TEXT,                              -- required when a revision reclassifies the event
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
-- Revisions are consecutive and recorded in order. This also refuses a second
-- copy of a revision, including INSERT OR REPLACE.
CREATE TRIGGER IF NOT EXISTS trg_external_loss_events_revision BEFORE INSERT ON external_loss_events
WHEN NEW.revision <> 1 + COALESCE((SELECT MAX(revision) FROM external_loss_events WHERE event_id = NEW.event_id), 0)
  OR NEW.recorded_at < COALESCE((SELECT MAX(recorded_at) FROM external_loss_events WHERE event_id = NEW.event_id), NEW.recorded_at)
BEGIN SELECT RAISE(ABORT, 'external_loss_events: revisions are consecutive and recorded in order'); END;
CREATE TRIGGER IF NOT EXISTS trg_external_loss_events_reclassified BEFORE INSERT ON external_loss_events
WHEN length(trim(COALESCE(NEW.change_reason, ''))) = 0 AND EXISTS (SELECT 1 FROM external_loss_events p
    WHERE p.event_id = NEW.event_id AND p.revision = NEW.revision - 1
      AND (p.event_kind <> NEW.event_kind OR p.root_cause <> NEW.root_cause OR p.taxonomy_version <> NEW.taxonomy_version))
BEGIN SELECT RAISE(ABORT, 'external_loss_events: a reclassification needs a change_reason'); END;
-- A revision is written in one transaction: subjects and sources first, the
-- event row last. The event row needs them, and once it exists they are sealed,
-- so nothing can be added to a revision that an as-of read may have returned.
CREATE TRIGGER IF NOT EXISTS trg_external_loss_events_complete BEFORE INSERT ON external_loss_events
WHEN NOT EXISTS (SELECT 1 FROM external_loss_event_subjects WHERE event_id = NEW.event_id AND revision = NEW.revision AND role IN ('origin','affected'))
  OR NOT EXISTS (SELECT 1 FROM external_loss_event_sources WHERE event_id = NEW.event_id AND revision = NEW.revision AND kind = 'source' AND role = 'evidence')
  OR NOT EXISTS (SELECT 1 FROM external_loss_event_sources WHERE event_id = NEW.event_id AND revision = NEW.revision AND kind = 'loss_estimate')
BEGIN SELECT RAISE(ABORT, 'external_loss_events: a revision needs a subject, an evidence source and a loss estimate'); END;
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
  FOREIGN KEY (event_id, revision) REFERENCES external_loss_events (event_id, revision) DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX IF NOT EXISTS idx_external_loss_event_subjects_subject ON external_loss_event_subjects (subject_id, role);

CREATE TABLE IF NOT EXISTS external_loss_event_sources (
  event_id          TEXT    NOT NULL,
  revision          INTEGER NOT NULL,
  seq               INTEGER NOT NULL,
  kind              TEXT    NOT NULL CHECK (kind IN ('source','loss_estimate','timeline')),
  role              TEXT    CHECK (role IS NULL OR role IN ('evidence','pointer')),
  source_ref        TEXT,                                -- NULL only for an unknown loss estimate
  at                TEXT,                                -- timeline entries
  description       TEXT,                                -- timeline entries
  loss_state        TEXT    CHECK (loss_state IS NULL OR loss_state IN ('estimated','single_source','unknown')),
  loss_low          TEXT,
  loss_high         TEXT,
  loss_currency     TEXT,
  loss_method       TEXT    CHECK (loss_method IS NULL OR loss_method IN ('onchain_trace','issuer_postmortem','third_party_estimate')),
  source_confidence TEXT    CHECK (source_confidence IS NULL OR source_confidence IN ('onchain_reconciled','issuer_statement','third_party_report')),
  PRIMARY KEY (event_id, revision, seq),
  FOREIGN KEY (event_id, revision) REFERENCES external_loss_events (event_id, revision) DEFERRABLE INITIALLY DEFERRED,
  CHECK (kind <> 'source' OR role IS NOT NULL),
  CHECK (kind <> 'timeline' OR (at IS NOT NULL AND description IS NOT NULL)),
  -- a loss figure is never stored without method and source confidence
  CHECK (length(COALESCE(source_ref, '')) > 0 OR (kind = 'loss_estimate' AND loss_state = 'unknown')),
  CHECK ((kind = 'loss_estimate') = (loss_state IS NOT NULL)),
  CHECK (kind <> 'loss_estimate' OR loss_state = 'unknown' OR (loss_low IS NOT NULL AND loss_high IS NOT NULL
         AND loss_currency IS NOT NULL AND loss_method IS NOT NULL AND source_confidence IS NOT NULL)),
  CHECK ((loss_low IS NULL AND loss_high IS NULL) OR (kind = 'loss_estimate' AND loss_state <> 'unknown'))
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
CREATE TRIGGER IF NOT EXISTS trg_external_loss_event_reviews_no_replace BEFORE INSERT ON external_loss_event_reviews
WHEN EXISTS (SELECT 1 FROM external_loss_event_reviews WHERE id = NEW.id)
BEGIN SELECT RAISE(ABORT, 'external_loss_event_reviews: append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_external_loss_event_reviews_no_delete BEFORE DELETE ON external_loss_event_reviews
BEGIN SELECT RAISE(ABORT, 'external_loss_event_reviews: append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_external_loss_event_reviews_no_update BEFORE UPDATE ON external_loss_event_reviews
BEGIN SELECT RAISE(ABORT, 'external_loss_event_reviews: append-only'); END;

CREATE TRIGGER IF NOT EXISTS trg_external_loss_event_subjects_sealed BEFORE INSERT ON external_loss_event_subjects
WHEN EXISTS (SELECT 1 FROM external_loss_events WHERE event_id = NEW.event_id AND revision = NEW.revision)
BEGIN SELECT RAISE(ABORT, 'external_loss_event_subjects: this revision is sealed; record a new one'); END;
CREATE TRIGGER IF NOT EXISTS trg_external_loss_event_subjects_no_delete BEFORE DELETE ON external_loss_event_subjects
BEGIN SELECT RAISE(ABORT, 'external_loss_event_subjects: append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_external_loss_event_subjects_no_update BEFORE UPDATE ON external_loss_event_subjects
BEGIN SELECT RAISE(ABORT, 'external_loss_event_subjects: append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_external_loss_event_sources_sealed BEFORE INSERT ON external_loss_event_sources
WHEN EXISTS (SELECT 1 FROM external_loss_events WHERE event_id = NEW.event_id AND revision = NEW.revision)
BEGIN SELECT RAISE(ABORT, 'external_loss_event_sources: this revision is sealed; record a new one'); END;
CREATE TRIGGER IF NOT EXISTS trg_external_loss_event_sources_no_delete BEFORE DELETE ON external_loss_event_sources
BEGIN SELECT RAISE(ABORT, 'external_loss_event_sources: append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_external_loss_event_sources_no_update BEFORE UPDATE ON external_loss_event_sources
BEGIN SELECT RAISE(ABORT, 'external_loss_event_sources: append-only'); END;

-- Taxonomy version 1.
INSERT OR IGNORE INTO external_loss_event_taxonomy (taxonomy_version, term_type, term, definition, added_at)
  VALUES ('1', 'event_kind', 'contract_exploit', 'A defect in contract code was used to take or lock funds.', '2026-12-14');
INSERT OR IGNORE INTO external_loss_event_taxonomy (taxonomy_version, term_type, term, definition, added_at)
  VALUES ('1', 'event_kind', 'oracle_manipulation', 'A price or data feed the subject relied on was moved or corrupted to extract value.', '2026-12-14');
INSERT OR IGNORE INTO external_loss_event_taxonomy (taxonomy_version, term_type, term, definition, added_at)
  VALUES ('1', 'event_kind', 'bridge_failure', 'A bridge or its validators released, minted or locked assets incorrectly.', '2026-12-14');
INSERT OR IGNORE INTO external_loss_event_taxonomy (taxonomy_version, term_type, term, definition, added_at)
  VALUES ('1', 'event_kind', 'governance_or_admin_compromise', 'Governance or an admin key was captured or misused to change the subject.', '2026-12-14');
INSERT OR IGNORE INTO external_loss_event_taxonomy (taxonomy_version, term_type, term, definition, added_at)
  VALUES ('1', 'event_kind', 'malicious_upgrade', 'An upgrade introduced code that took or locked funds.', '2026-12-14');
INSERT OR IGNORE INTO external_loss_event_taxonomy (taxonomy_version, term_type, term, definition, added_at)
  VALUES ('1', 'event_kind', 'insolvency', 'Liabilities exceeded assets (for example bad debt or a reserve shortfall) without an exploit.', '2026-12-14');
INSERT OR IGNORE INTO external_loss_event_taxonomy (taxonomy_version, term_type, term, definition, added_at)
  VALUES ('1', 'event_kind', 'chain_halt', 'The chain or a sequencer the subject runs on stopped producing or finalizing blocks.', '2026-12-14');
INSERT OR IGNORE INTO external_loss_event_taxonomy (taxonomy_version, term_type, term, definition, added_at)
  VALUES ('1', 'event_kind', 'exit_fraud', 'The operators took the funds they controlled.', '2026-12-14');
INSERT OR IGNORE INTO external_loss_event_taxonomy (taxonomy_version, term_type, term, definition, added_at)
  VALUES ('1', 'root_cause', 'code_logic_error', 'Incorrect logic, arithmetic or state handling in code.', '2026-12-14');
INSERT OR IGNORE INTO external_loss_event_taxonomy (taxonomy_version, term_type, term, definition, added_at)
  VALUES ('1', 'root_cause', 'access_control', 'Missing or wrong permission checks.', '2026-12-14');
INSERT OR IGNORE INTO external_loss_event_taxonomy (taxonomy_version, term_type, term, definition, added_at)
  VALUES ('1', 'root_cause', 'key_compromise', 'Private keys or signer sets were obtained by an attacker.', '2026-12-14');
INSERT OR IGNORE INTO external_loss_event_taxonomy (taxonomy_version, term_type, term, definition, added_at)
  VALUES ('1', 'root_cause', 'oracle_design', 'The feed design allowed manipulation or stale data.', '2026-12-14');
INSERT OR IGNORE INTO external_loss_event_taxonomy (taxonomy_version, term_type, term, definition, added_at)
  VALUES ('1', 'root_cause', 'economic_design', 'Parameters or mechanism design allowed a loss without a code defect.', '2026-12-14');
INSERT OR IGNORE INTO external_loss_event_taxonomy (taxonomy_version, term_type, term, definition, added_at)
  VALUES ('1', 'root_cause', 'dependency_failure', 'A dependency (bridge, oracle, custodian, upstream protocol) failed.', '2026-12-14');
INSERT OR IGNORE INTO external_loss_event_taxonomy (taxonomy_version, term_type, term, definition, added_at)
  VALUES ('1', 'root_cause', 'governance_process', 'The governance process allowed a harmful proposal.', '2026-12-14');
INSERT OR IGNORE INTO external_loss_event_taxonomy (taxonomy_version, term_type, term, definition, added_at)
  VALUES ('1', 'root_cause', 'operational_error', 'A configuration or deployment mistake by the operators.', '2026-12-14');
INSERT OR IGNORE INTO external_loss_event_taxonomy (taxonomy_version, term_type, term, definition, added_at)
  VALUES ('1', 'root_cause', 'insider_action', 'People with privileged access acted against users.', '2026-12-14');
INSERT OR IGNORE INTO external_loss_event_taxonomy (taxonomy_version, term_type, term, definition, added_at)
  VALUES ('1', 'root_cause', 'consensus_failure', 'Consensus or block production failed.', '2026-12-14');
INSERT OR IGNORE INTO external_loss_event_taxonomy (taxonomy_version, term_type, term, definition, added_at)
  VALUES ('1', 'root_cause', 'unknown', 'Not yet determined from primary evidence.', '2026-12-14');
