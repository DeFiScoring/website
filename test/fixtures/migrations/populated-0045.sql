-- Populated-upgrade seed (#251, #82), applied once 0045 has run: one row in
-- every evidence, model, ranking and coverage table that 0067 guards and no
-- earlier stage fills, so its triggers are created over existing rows and those
-- rows are compared after every later migration. Synthetic values only.

-- 0020 lineage: observation -> feature -> evaluation -> dimension value
INSERT INTO observations (observation_id, obs_key, series_key, revision, content_hash, state, late, envelope_json, subject_type, subject_id, metric_key, evidence_type, value_text, unit, status, source_id, observed_at, ingested_at, job_run_id) VALUES
  ('a000000000000000000000000000000000000000000000000000000000000001', 'fixture|price|1', 'fixture|price', 1, 'fixture-content-1', 'current', 0, '{"dataset":"price"}', 'asset', 'asset:fixture-1', 'price', 'market_feed', '1.25', 'USD', 'observed', 'fixture-source', '2026-01-01T00:00:00.000Z', '2026-01-01T00:01:00.000Z', 'run_fixture_1');
INSERT INTO features (feature_id, subject_type, subject_id, feature_key, definition_version, value_text, unit, status, window_start, window_end, sampling_json, computed_at, age_seconds, missingness_json) VALUES
  ('b000000000000000000000000000000000000000000000000000000000000001', 'asset', 'fixture-1', 'price_median', '1', '1.25', 'USD', 'observed', '2026-01-01T00:00:00.000Z', '2026-01-01T01:00:00.000Z', '{"expected":1}', '2026-01-01T01:00:00.000Z', 3600, '[]');
INSERT INTO feature_inputs (feature_id, observation_id, subject_type, subject_id, linked_at) VALUES
  ('b000000000000000000000000000000000000000000000000000000000000001', 'a000000000000000000000000000000000000000000000000000000000000001', 'asset', 'fixture-1', '2026-01-01T01:00:00.000Z');
INSERT INTO model_evaluations (evaluation_id, subject_type, subject_id, version_id, params_hash, as_of, evaluated_at, status, resolved_weights_json, coverage_json, output_json, output_hash) VALUES
  ('c000000000000000000000000000000000000000000000000000000000000001', 'asset', 'fixture-1', 'fixturefamily@1', '0000000000000000000000000000000000000000000000000000000000000002', '2026-01-02T00:00:00.000Z', '2026-01-02T00:01:00.000Z', 'complete', '{"liquidity":1}', '{}', '{}', 'c000000000000000000000000000000000000000000000000000000000000002');
INSERT INTO evaluation_inputs (evaluation_id, feature_id, subject_type, subject_id, linked_at) VALUES
  ('c000000000000000000000000000000000000000000000000000000000000001', 'b000000000000000000000000000000000000000000000000000000000000001', 'asset', 'fixture-1', '2026-01-02T00:01:00.000Z');
INSERT INTO dimension_values (dimension_value_id, evaluation_id, subject_type, subject_id, dimension_key, state, severity, direction, horizon, top_features_json, created_at) VALUES
  ('d000000000000000000000000000000000000000000000000000000000000001', 'c000000000000000000000000000000000000000000000000000000000000001', 'asset', 'fixture-1', 'liquidity', 'assessed', 40, 'higher_is_more_risk', 'P30D', '[]', '2026-01-02T00:01:00.000Z');

-- 0019, 0025 and 0045: a second, earlier version, and one record of each kind
INSERT INTO model_versions (version_id, family_id, version, class_label, subject_types, quantity, params_json, params_hash, author_role, created_at) VALUES
  ('fixturefamily@0', 'fixturefamily', '0', '_protocol', '["protocol"]', 'risk_severity', '{"w":0}', '0000000000000000000000000000000000000000000000000000000000000003', 'model_author', '2025-12-01T00:00:00.000Z');
INSERT INTO model_gate_artifacts (version_id, artifact, content_json, content_hash, author_role, recorded_at) VALUES
  ('fixturefamily@1', 'model_card', '{"title":"fixture"}', 'e000000000000000000000000000000000000000000000000000000000000001', 'model_author', '2026-01-02T00:00:00.000Z');
INSERT INTO class_gate_events (class_label, state, version_id, actor_role, reason, at) VALUES
  ('_protocol', 'in_research', 'fixturefamily@1', 'model_steward', 'fixture: research started', '2026-01-02T00:00:00.000Z');
INSERT INTO model_change_reviews (version_id, previous_version_id, param_diff_json, card_ref, fixtures_hash, decision, reviewer_role, reason, at) VALUES
  ('fixturefamily@1', 'fixturefamily@0', '{"w":[0,1]}', 'fixture-card-1', 'e000000000000000000000000000000000000000000000000000000000000002', 'rejected', 'model_reviewer', 'fixture: needs more evidence', '2026-01-03T00:00:00.000Z');
INSERT INTO model_shadow_runs (version_id, active_version_id, cycles_json, cycles, replay_ref, impact_json, impact_hash, completed_at) VALUES
  ('fixturefamily@1', 'fixturefamily@0', '["2026-01-03"]', 1, 'fixture-replay-1', '{}', 'e000000000000000000000000000000000000000000000000000000000000003', '2026-01-03T00:00:00.000Z');
INSERT INTO model_canary_plans (version_id, selection_rule, subjects_json, entry_criteria_json, exit_criteria_json, guardrails_json, actor_role, at) VALUES
  ('fixturefamily@1', 'fixture rule', '["fixture-1"]', '[]', '[]', '{}', 'model_steward', '2026-01-03T00:00:00.000Z');
INSERT INTO model_guardrail_events (version_id, stage, metric, observed, limit_value, at) VALUES
  ('fixturefamily@1', 'canary', 'fixture_metric', 0.25, 0.1, '2026-01-04T00:00:00.000Z');
INSERT INTO model_promotions (version_id, previous_version_id, changelog_json, actor_role, at) VALUES
  ('fixturefamily@0', NULL, '{"what":"fixture","why":"fixture","expected_effect":"none"}', 'model_steward', '2025-12-02T00:00:00.000Z');
INSERT INTO model_rollbacks (withdrawn_version_id, restored_version_id, actor_role, reason, at) VALUES
  ('fixturefamily@1', 'fixturefamily@0', 'model_steward', 'fixture: rollback record', '2026-01-05T00:00:00.000Z');
INSERT INTO model_version_reviews (version_id, tier, rubric_json, review_by, retirement_conditions_json, actor_role, recorded_at) VALUES
  ('fixturefamily@1', 'tier_2', '{}', '2026-07-01', '["fixture condition"]', 'model_steward', '2026-01-02T00:00:00.000Z');
INSERT INTO risk_snapshots (snapshot_id, cohort_id, as_of, published_at, state, model_versions_json, content_hash, coverage_json) VALUES
  ('7000000000000000000000000000000000000000000000000000000000000001', 'fixture-guards', '2026-01-05T00:00:00.000Z', '2026-01-05T00:01:00.000Z', 'published', '["fixturefamily@1"]', '7000000000000000000000000000000000000000000000000000000000000002', '{"subjects":1}');
INSERT INTO risk_snapshot_items (snapshot_id, subject_type, subject_id, version_id, as_of, state, item_json, evidence_json, item_hash) VALUES
  ('7000000000000000000000000000000000000000000000000000000000000001', 'asset', 'fixture-1', 'fixturefamily@1', '2026-01-05T00:00:00.000Z', 'pending_review', '{"reasons":["fixture_reason"]}', '["evidence:fixture-1"]', '7000000000000000000000000000000000000000000000000000000000000003');
INSERT INTO risk_snapshot_pointer_events (cohort_id, snapshot_id, at) VALUES
  ('fixture-guards', '7000000000000000000000000000000000000000000000000000000000000001', '2026-01-05T00:01:00.000Z');
INSERT INTO model_monitoring_indicators (snapshot_id, version_id, indicator, window, value_text, status, detail_json, computed_at) VALUES
  ('7000000000000000000000000000000000000000000000000000000000000001', 'fixturefamily@1', 'fixture_indicator', 'P30D', '0.5', 'limit_not_set', '{}', '2026-01-05T00:00:00.000Z');
INSERT INTO model_governance_cutover (cutover_id, cutover_at, actor_role, reason, recorded_at) VALUES
  (1, '2026-01-06T00:00:00.000Z', 'model_owner', 'fixture: cutover record', '2026-01-06T00:00:00.000Z');

-- 0023, 0024, 0032 and 0037: a published ranking with one coverage row, an
-- inclusion decision and a stored evidence object
INSERT INTO rank_snapshots (snapshot_id, cohort_id, revision, snapshot_at, measure, max_observation_age_s, tie_policy, inclusion_policy_version, source_policy_version, netting_policy_version, arithmetic_version, builder_version, n_catalogued, n_eligible, n_ranked, n_withheld, n_excluded, n_pending, content_hash, status, created_at, published_at) VALUES
  ('rank_fixture_1', 'fixture-cohort', 1, '2026-01-05T00:00:00.000Z', 'market_cap', 3600, '{}', '1', '1', '1', '1', '1', 0, 0, 0, 0, 0, 0, 'f000000000000000000000000000000000000000000000000000000000000001', 'published', '2026-01-05T00:00:00.000Z', '2026-01-05T00:01:00.000Z');
INSERT INTO coverage_metrics (snapshot_id, cohort_id, snapshot_at, chain, metric, status, reason, rules_version, recorded_at) VALUES
  ('rank_fixture_1', 'fixture-cohort', '2026-01-05T00:00:00.000Z', '*', 'entity', 'not-available', 'fixture: nothing catalogued', '1', '2026-01-05T00:01:00.000Z');
INSERT INTO inclusion_decisions (decision_id, subject_type, subject_id, policy_version, decision, reasons, evidence, decided_at, decided_by_kind, decided_by) VALUES
  ('dec_fixture_1', 'asset', 'ast_01jf00000000000000000000a1', '1', 'pending', '["fixture_reason"]', '{}', 1767225600000, 'job', 'run_fixture_1');
INSERT INTO evidence_objects (ref, key, cls, size, ingested_at) VALUES
  ('sha256:9000000000000000000000000000000000000000000000000000000000000001', 'evidence/fixture-1', 'evidence', 12, '2026-01-01T00:00:00.000Z');

-- 0034 overrides: one withholding with its audit row, later revoked
INSERT INTO risk_overrides (override_id, subject_type, subject_id, kind, reason_code, reason_text, evidence_refs_json, actor_role, approval_ref, starts_at, expires_at, review_by, created_at) VALUES
  ('ovr_fixture_guard', 'asset', 'fixture-1', 'withhold', 'material_incident', 'populated-upgrade fixture: withheld', '["evidence:fixture-9"]', 'risk_reviewer', 'review-log#fixture-9', '2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z', '2026-01-15T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
INSERT INTO risk_override_audit (override_id, record_hash, actor_role, at) VALUES
  ('ovr_fixture_guard', '9000000000000000000000000000000000000000000000000000000000000009', 'risk_reviewer', '2026-01-01T00:00:00.000Z');
INSERT INTO risk_override_events (override_id, event, actor_role, reason, at) VALUES
  ('ovr_fixture_guard', 'revoked', 'risk_reviewer', 'populated-upgrade fixture: resolved', '2026-01-03T00:00:00.000Z');
