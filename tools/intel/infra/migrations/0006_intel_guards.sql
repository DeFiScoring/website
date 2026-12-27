-- 0006 Guards that the first five migrations left open (INT-019 #1087).
--
-- SQLite runs no delete trigger for the row that INSERT OR REPLACE removes, so
-- an append-only table also needs a check before the insert. A check like that
-- also runs before ON CONFLICT, so the tables whose writers resend a row with
-- ON CONFLICT DO NOTHING cannot have it: artifacts, provenance, evidence, the
-- quarantine lists and the queue findings. The suite checks that no intel code
-- uses REPLACE.
--
-- A TEXT PRIMARY KEY accepts NULL, and "<>" is never true for NULL, so ids are
-- checked with IS NULL and IS NOT.

-- Refused: these are written once, by one writer.
CREATE TRIGGER IF NOT EXISTS trg_ei_schema_versions_no_replace BEFORE INSERT ON ei_schema_versions
WHEN EXISTS (SELECT 1 FROM ei_schema_versions WHERE version = NEW.version)
  OR EXISTS (SELECT 1 FROM ei_schema_versions WHERE name = NEW.name)
BEGIN SELECT RAISE(ABORT, 'ei_schema_versions: this row exists and is never replaced'); END;

CREATE TRIGGER IF NOT EXISTS trg_ei_candidates_no_replace BEFORE INSERT ON ei_candidates
WHEN EXISTS (SELECT 1 FROM ei_candidates WHERE id = NEW.id)
  OR EXISTS (SELECT 1 FROM ei_candidates WHERE kind = NEW.kind AND content_digest = NEW.content_digest)
BEGIN SELECT RAISE(ABORT, 'ei_candidates: this row exists and is never replaced'); END;

CREATE TRIGGER IF NOT EXISTS trg_ei_candidate_evidence_no_replace BEFORE INSERT ON ei_candidate_evidence
WHEN EXISTS (SELECT 1 FROM ei_candidate_evidence WHERE candidate_id = NEW.candidate_id AND evidence_id = NEW.evidence_id)
BEGIN SELECT RAISE(ABORT, 'ei_candidate_evidence: this row exists and is never replaced'); END;

CREATE TRIGGER IF NOT EXISTS trg_ei_admission_decisions_no_replace BEFORE INSERT ON ei_admission_decisions
WHEN EXISTS (SELECT 1 FROM ei_admission_decisions WHERE id = NEW.id)
BEGIN SELECT RAISE(ABORT, 'ei_admission_decisions: this row exists and is never replaced'); END;

CREATE TRIGGER IF NOT EXISTS trg_ei_releases_no_replace BEFORE INSERT ON ei_releases
WHEN EXISTS (SELECT 1 FROM ei_releases WHERE id = NEW.id)
  OR EXISTS (SELECT 1 FROM ei_releases WHERE version = NEW.version)
  OR EXISTS (SELECT 1 FROM ei_releases WHERE manifest_digest = NEW.manifest_digest)
BEGIN SELECT RAISE(ABORT, 'ei_releases: this row exists and is never replaced'); END;

CREATE TRIGGER IF NOT EXISTS trg_ei_release_members_no_replace BEFORE INSERT ON ei_release_members
WHEN EXISTS (SELECT 1 FROM ei_release_members WHERE release_id = NEW.release_id AND candidate_id = NEW.candidate_id)
BEGIN SELECT RAISE(ABORT, 'ei_release_members: this row exists and is never replaced'); END;

CREATE TRIGGER IF NOT EXISTS trg_ei_register_snapshots_no_replace BEFORE INSERT ON ei_register_snapshots
WHEN EXISTS (SELECT 1 FROM ei_register_snapshots WHERE seq = NEW.seq)
  OR EXISTS (SELECT 1 FROM ei_register_snapshots WHERE id = NEW.id)
  OR EXISTS (SELECT 1 FROM ei_register_snapshots WHERE manifest_digest = NEW.manifest_digest)
BEGIN SELECT RAISE(ABORT, 'ei_register_snapshots: this row exists and is never replaced'); END;

CREATE TRIGGER IF NOT EXISTS trg_ei_register_snapshot_sheets_no_replace BEFORE INSERT ON ei_register_snapshot_sheets
WHEN EXISTS (SELECT 1 FROM ei_register_snapshot_sheets WHERE snapshot_id = NEW.snapshot_id AND sheet = NEW.sheet)
BEGIN SELECT RAISE(ABORT, 'ei_register_snapshot_sheets: this row exists and is never replaced'); END;

CREATE TRIGGER IF NOT EXISTS trg_ei_register_snapshot_rows_no_replace BEFORE INSERT ON ei_register_snapshot_rows
WHEN EXISTS (SELECT 1 FROM ei_register_snapshot_rows WHERE snapshot_id = NEW.snapshot_id AND sheet = NEW.sheet AND row_id = NEW.row_id)
BEGIN SELECT RAISE(ABORT, 'ei_register_snapshot_rows: this row exists and is never replaced'); END;

CREATE TRIGGER IF NOT EXISTS trg_ei_register_deviations_no_replace BEFORE INSERT ON ei_register_deviations
WHEN EXISTS (SELECT 1 FROM ei_register_deviations WHERE snapshot_id = NEW.snapshot_id AND seq = NEW.seq)
BEGIN SELECT RAISE(ABORT, 'ei_register_deviations: this row exists and is never replaced'); END;

CREATE TRIGGER IF NOT EXISTS trg_ei_quarantine_incidents_no_replace BEFORE INSERT ON ei_quarantine_incidents
WHEN EXISTS (SELECT 1 FROM ei_quarantine_incidents WHERE id = NEW.id)
BEGIN SELECT RAISE(ABORT, 'ei_quarantine_incidents: this row exists and is never replaced'); END;

CREATE TRIGGER IF NOT EXISTS trg_ei_retention_holds_no_replace BEFORE INSERT ON ei_retention_holds
WHEN EXISTS (SELECT 1 FROM ei_retention_holds WHERE id = NEW.id)
BEGIN SELECT RAISE(ABORT, 'ei_retention_holds: this row exists and is never replaced'); END;

CREATE TRIGGER IF NOT EXISTS trg_ei_queue_replays_no_replace BEFORE INSERT ON ei_queue_replays
WHEN EXISTS (SELECT 1 FROM ei_queue_replays WHERE id = NEW.id)
  OR EXISTS (SELECT 1 FROM ei_queue_replays WHERE message_id = NEW.message_id)
  OR EXISTS (SELECT 1 FROM ei_queue_replays WHERE effect_key = NEW.effect_key AND replay_count = NEW.replay_count)
BEGIN SELECT RAISE(ABORT, 'ei_queue_replays: this row exists and is never replaced'); END;

CREATE TRIGGER IF NOT EXISTS trg_ei_queue_attempts_no_replace BEFORE INSERT ON ei_queue_attempts
WHEN EXISTS (SELECT 1 FROM ei_queue_attempts WHERE id = NEW.id)
BEGIN SELECT RAISE(ABORT, 'ei_queue_attempts: this row exists and is never replaced'); END;

CREATE TRIGGER IF NOT EXISTS trg_ei_queue_audit_no_replace BEFORE INSERT ON ei_queue_audit
WHEN EXISTS (SELECT 1 FROM ei_queue_audit WHERE id = NEW.id)
BEGIN SELECT RAISE(ABORT, 'ei_queue_audit: this row exists and is never replaced'); END;

-- Every named row has a name.
CREATE TRIGGER IF NOT EXISTS trg_ei_evidence_named BEFORE INSERT ON ei_evidence
WHEN NEW.id IS NULL
BEGIN SELECT RAISE(ABORT, 'ei_evidence: id is required'); END;

CREATE TRIGGER IF NOT EXISTS trg_ei_candidates_named BEFORE INSERT ON ei_candidates
WHEN NEW.id IS NULL
BEGIN SELECT RAISE(ABORT, 'ei_candidates: id is required'); END;

CREATE TRIGGER IF NOT EXISTS trg_ei_releases_named BEFORE INSERT ON ei_releases
WHEN NEW.id IS NULL
BEGIN SELECT RAISE(ABORT, 'ei_releases: id is required'); END;

CREATE TRIGGER IF NOT EXISTS trg_ei_quarantine_objects_named BEFORE INSERT ON ei_quarantine_objects
WHEN NEW.digest IS NULL
BEGIN SELECT RAISE(ABORT, 'ei_quarantine_objects: digest is required'); END;

CREATE TRIGGER IF NOT EXISTS trg_ei_quarantine_provenance_named BEFORE INSERT ON ei_quarantine_provenance
WHEN NEW.provenance_id IS NULL
BEGIN SELECT RAISE(ABORT, 'ei_quarantine_provenance: provenance_id is required'); END;

CREATE TRIGGER IF NOT EXISTS trg_ei_quarantine_parts_named BEFORE INSERT ON ei_quarantine_parts
WHEN NEW.provenance_id IS NULL
BEGIN SELECT RAISE(ABORT, 'ei_quarantine_parts: provenance_id is required'); END;

CREATE TRIGGER IF NOT EXISTS trg_ei_quarantine_removals_named BEFORE INSERT ON ei_quarantine_removals
WHEN NEW.digest IS NULL
BEGIN SELECT RAISE(ABORT, 'ei_quarantine_removals: digest is required'); END;

CREATE TRIGGER IF NOT EXISTS trg_ei_queue_messages_named BEFORE INSERT ON ei_queue_messages
WHEN NEW.message_id IS NULL
BEGIN SELECT RAISE(ABORT, 'ei_queue_messages: message_id is required'); END;

CREATE TRIGGER IF NOT EXISTS trg_ei_queue_effects_named BEFORE INSERT ON ei_queue_effects
WHEN NEW.effect_key IS NULL
BEGIN SELECT RAISE(ABORT, 'ei_queue_effects: effect_key is required'); END;

CREATE TRIGGER IF NOT EXISTS trg_ei_queue_dead_letters_named BEFORE INSERT ON ei_queue_dead_letters
WHEN NEW.dlq_id IS NULL
BEGIN SELECT RAISE(ABORT, 'ei_queue_dead_letters: dlq_id is required'); END;

-- A key never changes, not even to NULL.
CREATE TRIGGER IF NOT EXISTS trg_ei_evidence_key BEFORE UPDATE ON ei_evidence
WHEN NEW.id IS NOT OLD.id OR NEW.provenance_id IS NOT OLD.provenance_id
BEGIN SELECT RAISE(ABORT, 'ei_evidence: the key of a row never changes'); END;

CREATE TRIGGER IF NOT EXISTS trg_ei_queue_messages_key BEFORE UPDATE ON ei_queue_messages
WHEN NEW.message_id IS NOT OLD.message_id OR NEW.effect_key IS NOT OLD.effect_key
BEGIN SELECT RAISE(ABORT, 'ei_queue_messages: the key of a row never changes'); END;

CREATE TRIGGER IF NOT EXISTS trg_ei_queue_effects_key BEFORE UPDATE ON ei_queue_effects
WHEN NEW.effect_key IS NOT OLD.effect_key
BEGIN SELECT RAISE(ABORT, 'ei_queue_effects: the key of a row never changes'); END;

CREATE TRIGGER IF NOT EXISTS trg_ei_queue_dead_letters_key BEFORE UPDATE ON ei_queue_dead_letters
WHEN NEW.dlq_id IS NOT OLD.dlq_id
BEGIN SELECT RAISE(ABORT, 'ei_queue_dead_letters: the key of a row never changes'); END;

-- One person under two spellings is still one person.
CREATE TRIGGER IF NOT EXISTS trg_ei_decisions_same_person BEFORE INSERT ON ei_admission_decisions
WHEN lower(trim(NEW.reviewer_id)) = (SELECT lower(trim(proposer_id)) FROM ei_candidates WHERE id = NEW.candidate_id)
BEGIN SELECT RAISE(ABORT, 'separation of duties: the reviewer cannot be the proposer'); END;

-- The list of applied migrations is a record too.
CREATE TRIGGER IF NOT EXISTS trg_ei_schema_versions_no_update BEFORE UPDATE ON ei_schema_versions
BEGIN SELECT RAISE(ABORT, 'ei_schema_versions is append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_ei_schema_versions_no_delete BEFORE DELETE ON ei_schema_versions
BEGIN SELECT RAISE(ABORT, 'ei_schema_versions is append-only'); END;

INSERT INTO ei_schema_versions (version, name, applied_note) VALUES (6, '0006_intel_guards', 'no replacement of append-only rows, no unnamed rows, reviewer names compared without case');
