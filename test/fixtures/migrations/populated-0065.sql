-- One stored model validation (0065), so 0082's role guard is created over an
-- existing row. Synthetic; needs populated-0045.sql's model version.
INSERT INTO model_validations (version_id, params_hash, author_ref, author_role, validator_ref, validator_role, independence, scopes_json, evidence_json, outcome, findings_json, statement, at, valid_until) VALUES
  ('fixturefamily@0', 'sha256:0000000000000000000000000000000000000000000000000000000000000003',
   'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'model_author',
   'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'independent_validator', 'separate_person',
   '["conceptual_soundness"]', '[{"kind":"independent_oracle","ref":"synthetic/oracle","sha256":"sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"}]',
   'passed', '[]', 'Populated-upgrade fixture.', '2026-01-02T00:00:00.000Z', '2026-07-01T00:00:00.000Z');
