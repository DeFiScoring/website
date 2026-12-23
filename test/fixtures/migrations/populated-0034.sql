-- Populated-upgrade seed (#525, #82), applied once 0034 has run: risk
-- overrides with their audit rows and one revocation, so 0048 adds its columns
-- to a table that holds rows and those rows are compared after every later
-- migration. One withholding, one revoked cap. Synthetic values only.

INSERT INTO risk_overrides (override_id, subject_type, subject_id, kind, dimension_key, min_severity, reason_code, reason_text, evidence_refs_json, actor_role, approval_ref, starts_at, expires_at, review_by, created_at) VALUES
  ('ovr_fixture_withhold', 'asset', 'ast_fixture_a', 'withhold',      NULL,        NULL, 'material_incident', 'populated-upgrade fixture: withheld — en révision', '["evidence:fixture-1","evidence:fixture-2"]', 'risk_reviewer', 'review-log#fixture-1', '2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z', '2026-01-15T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
  ('ovr_fixture_cap',      'asset', 'ast_fixture_b', 'cap_dimension', 'liquidity', 60,   'source_dispute',    'populated-upgrade fixture: capped, then revoked',      '["evidence:fixture-3"]',                      'risk_reviewer', 'review-log#fixture-2', '2026-01-02T00:00:00.000Z', '2026-02-02T00:00:00.000Z', '2026-01-16T00:00:00.000Z', '2026-01-02T00:00:00.000Z');
INSERT INTO risk_override_audit (override_id, record_hash, actor_role, at) VALUES
  ('ovr_fixture_withhold', '1111111111111111111111111111111111111111111111111111111111111111', 'risk_reviewer', '2026-01-01T00:00:00.000Z'),
  ('ovr_fixture_cap',      '2222222222222222222222222222222222222222222222222222222222222222', 'risk_reviewer', '2026-01-02T00:00:00.000Z');
INSERT INTO risk_override_events (override_id, event, actor_role, reason, at) VALUES
  ('ovr_fixture_cap', 'revoked', 'risk_reviewer', 'populated-upgrade fixture: dispute settled', '2026-01-03T00:00:00.000Z');
