-- 0065 model validations (#185, #526; policy #527). Slot claimed by
-- DFS-20261223-S05 on #200; moved from test/fixtures/model-validation/.
-- Additive: one new table, its index and triggers. No existing row changes.
--
-- One append-only row per independent validation of one model version.
-- Identities are opaque sha256 references; no names or contacts are stored.
-- A correction is a later row (the latest governs in worker/lib/model-validation.js).
CREATE TABLE IF NOT EXISTS model_validations (
  validation_id   INTEGER PRIMARY KEY AUTOINCREMENT,
  version_id      TEXT NOT NULL REFERENCES model_versions(version_id),
  params_hash     TEXT NOT NULL CHECK (params_hash GLOB 'sha256:*' AND length(params_hash) = 71),
  author_ref      TEXT NOT NULL CHECK (author_ref GLOB 'sha256:*' AND length(author_ref) = 71),
  author_role     TEXT NOT NULL,
  validator_ref   TEXT NOT NULL CHECK (validator_ref GLOB 'sha256:*' AND length(validator_ref) = 71),
  validator_role  TEXT NOT NULL,
  independence    TEXT NOT NULL CHECK (independence IN ('second_role','separate_person','external_reviewer','review_group')),
  scopes_json     TEXT NOT NULL CHECK (json_valid(scopes_json)),
  evidence_json   TEXT NOT NULL CHECK (json_valid(evidence_json) AND json_array_length(evidence_json) > 0),
  outcome         TEXT NOT NULL CHECK (outcome IN ('passed','passed_with_findings','failed')),
  findings_json   TEXT NOT NULL CHECK (json_valid(findings_json)),
  statement       TEXT NOT NULL,
  engagement_ref  TEXT,
  quorum_json     TEXT CHECK (quorum_json IS NULL OR json_valid(quorum_json)),
  minutes_ref     TEXT,
  at              TEXT NOT NULL,
  valid_until     TEXT,
  -- The latest row governs, so a date that cannot be read would hide a failed validation.
  CHECK (at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T*' AND julianday(at) IS NOT NULL),
  CHECK (valid_until IS NULL OR (valid_until GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T*' AND julianday(valid_until) IS NOT NULL)),
  CHECK (validator_ref <> author_ref),
  CHECK (validator_role <> author_role),
  CHECK (independence <> 'external_reviewer' OR engagement_ref IS NOT NULL),
  CHECK (independence <> 'review_group' OR (quorum_json IS NOT NULL AND minutes_ref IS NOT NULL)),
  CHECK (outcome = 'passed' OR json_array_length(findings_json) > 0)
);
CREATE INDEX IF NOT EXISTS model_validations_version ON model_validations (version_id, at);
CREATE TRIGGER IF NOT EXISTS model_validations_no_update BEFORE UPDATE ON model_validations
  BEGIN SELECT RAISE(ABORT, 'model_validations is append-only'); END;
CREATE TRIGGER IF NOT EXISTS model_validations_no_delete BEFORE DELETE ON model_validations
  BEGIN SELECT RAISE(ABORT, 'model_validations is append-only'); END;
-- INSERT OR REPLACE deletes the stored row without firing the delete trigger.
CREATE TRIGGER IF NOT EXISTS model_validations_no_replace BEFORE INSERT ON model_validations
WHEN EXISTS (SELECT 1 FROM model_validations WHERE validation_id = NEW.validation_id)
BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed: model_validations (append-only, this row is already recorded)'); END;

-- Backstop for any path into active that does not go through promote():
-- once the governance cutover (0045) is recorded, a version created at or after
-- it leaves canary for active only if its latest validation row is for exactly
-- its parameters, did not fail, is not dated in the future and has not expired.
-- Independence level, scopes and maximum age are policy and are checked in code
-- (worker/lib/model-validation.js). model_versions.params_hash is bare hex.
CREATE TRIGGER IF NOT EXISTS model_transitions_validated
BEFORE INSERT ON model_transitions
WHEN NEW.from_state = 'canary' AND NEW.to_state = 'active'
 AND EXISTS (SELECT 1 FROM model_governance_cutover c JOIN model_versions v ON v.version_id = NEW.version_id
             WHERE COALESCE(julianday(v.created_at) < julianday(c.cutover_at), 0) = 0)
 AND NOT EXISTS (
   SELECT 1 FROM model_validations r JOIN model_versions v ON v.version_id = r.version_id
   WHERE r.validation_id = (SELECT validation_id FROM model_validations WHERE version_id = NEW.version_id
                            ORDER BY julianday(at) DESC, validation_id DESC LIMIT 1)
     AND r.params_hash = 'sha256:' || v.params_hash
     AND r.outcome <> 'failed'
     AND julianday(r.at) <= julianday(NEW.at)
     AND (r.valid_until IS NULL OR julianday(r.valid_until) > julianday(NEW.at)))
BEGIN SELECT RAISE(ABORT, 'model_transitions: no current independent validation of these parameters (#527)'); END;
