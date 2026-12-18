-- PROPOSED (S21, #185/#526; policy #527). Not a migration: no slot is
-- requested until the owner records the #527 decision. test/model-validation.mjs
-- applies it on top of the real migrations.
--
-- One append-only row per validation of one model version. Identities are
-- opaque sha256 references; no names or contacts are stored. A correction is
-- a later row (the latest governs in worker/lib/model-validation.js).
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
