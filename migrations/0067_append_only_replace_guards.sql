-- 0067 stored evidence, model and snapshot rows cannot be replaced (#179, #187, #251).
-- Slot claimed by DFS-20261223-S05R on #200. Exercised by test/append-only-guards.mjs.
--
-- Additive: triggers only. No table, column or stored row changes.
--
-- These tables refuse DELETE and UPDATE by trigger, but INSERT OR REPLACE got
-- past both: SQLite deletes the conflicting row without firing the delete
-- trigger. An insert that would hit a stored key is now refused before SQLite
-- resolves the conflict. No Worker code uses OR REPLACE on these tables.
-- The messages keep SQLite's own wording, so code that recognises a lost race by
-- "UNIQUE constraint failed" still does.

-- Tables from 0019.
CREATE TRIGGER IF NOT EXISTS model_families_no_replace BEFORE INSERT ON model_families
WHEN EXISTS (SELECT 1 FROM model_families WHERE family_id = NEW.family_id)
BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed: model_families (append-only, this row is already recorded)'); END;
CREATE TRIGGER IF NOT EXISTS model_versions_no_replace BEFORE INSERT ON model_versions
WHEN EXISTS (SELECT 1 FROM model_versions WHERE version_id = NEW.version_id OR (family_id = NEW.family_id AND version = NEW.version))
BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed: model_versions (append-only, this row is already recorded)'); END;
CREATE TRIGGER IF NOT EXISTS model_transitions_no_replace BEFORE INSERT ON model_transitions
WHEN EXISTS (SELECT 1 FROM model_transitions WHERE transition_id = NEW.transition_id)
BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed: model_transitions (append-only, this row is already recorded)'); END;
CREATE TRIGGER IF NOT EXISTS model_gate_artifacts_no_replace BEFORE INSERT ON model_gate_artifacts
WHEN EXISTS (SELECT 1 FROM model_gate_artifacts WHERE artifact_row_id = NEW.artifact_row_id)
BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed: model_gate_artifacts (append-only, this row is already recorded)'); END;
CREATE TRIGGER IF NOT EXISTS class_gate_events_no_replace BEFORE INSERT ON class_gate_events
WHEN EXISTS (SELECT 1 FROM class_gate_events WHERE event_id = NEW.event_id)
BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed: class_gate_events (append-only, this row is already recorded)'); END;

-- Tables from 0020.
CREATE TRIGGER IF NOT EXISTS observations_no_replace BEFORE INSERT ON observations
WHEN EXISTS (SELECT 1 FROM observations WHERE observation_id = NEW.observation_id OR (obs_key = NEW.obs_key AND revision = NEW.revision))
BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed: observations (append-only, this row is already recorded)'); END;
CREATE TRIGGER IF NOT EXISTS observation_attempts_no_replace BEFORE INSERT ON observation_attempts
WHEN EXISTS (SELECT 1 FROM observation_attempts WHERE attempt_id = NEW.attempt_id)
BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed: observation_attempts (append-only, this row is already recorded)'); END;
CREATE TRIGGER IF NOT EXISTS observation_dead_letters_no_replace BEFORE INSERT ON observation_dead_letters
WHEN EXISTS (SELECT 1 FROM observation_dead_letters WHERE dead_letter_id = NEW.dead_letter_id)
BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed: observation_dead_letters (append-only, this row is already recorded)'); END;
CREATE TRIGGER IF NOT EXISTS model_evaluations_no_replace BEFORE INSERT ON model_evaluations
WHEN EXISTS (SELECT 1 FROM model_evaluations WHERE evaluation_id = NEW.evaluation_id)
BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed: model_evaluations (append-only, this row is already recorded)'); END;
CREATE TRIGGER IF NOT EXISTS evaluation_inputs_no_replace BEFORE INSERT ON evaluation_inputs
WHEN EXISTS (SELECT 1 FROM evaluation_inputs WHERE evaluation_id = NEW.evaluation_id AND feature_id = NEW.feature_id)
BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed: evaluation_inputs (append-only, this row is already recorded)'); END;
CREATE TRIGGER IF NOT EXISTS dimension_values_no_replace BEFORE INSERT ON dimension_values
WHEN EXISTS (SELECT 1 FROM dimension_values WHERE dimension_value_id = NEW.dimension_value_id OR (evaluation_id = NEW.evaluation_id AND dimension_key = NEW.dimension_key))
BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed: dimension_values (append-only, this row is already recorded)'); END;

-- Tables from 0021.
CREATE TRIGGER IF NOT EXISTS risk_snapshot_items_no_replace BEFORE INSERT ON risk_snapshot_items
WHEN EXISTS (SELECT 1 FROM risk_snapshot_items WHERE snapshot_id = NEW.snapshot_id AND subject_type = NEW.subject_type AND subject_id = NEW.subject_id)
BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed: risk_snapshot_items (append-only, this row is already recorded)'); END;
CREATE TRIGGER IF NOT EXISTS risk_snapshot_pointer_events_no_replace BEFORE INSERT ON risk_snapshot_pointer_events
WHEN EXISTS (SELECT 1 FROM risk_snapshot_pointer_events WHERE event_id = NEW.event_id)
BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed: risk_snapshot_pointer_events (append-only, this row is already recorded)'); END;

-- Tables from 0023.
CREATE TRIGGER IF NOT EXISTS rank_snapshots_no_replace BEFORE INSERT ON rank_snapshots
WHEN EXISTS (SELECT 1 FROM rank_snapshots WHERE snapshot_id = NEW.snapshot_id OR (cohort_id = NEW.cohort_id AND snapshot_at = NEW.snapshot_at AND revision = NEW.revision))
BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed: rank_snapshots (append-only, this row is already recorded)'); END;

-- Tables from 0024.
CREATE TRIGGER IF NOT EXISTS inclusion_decisions_no_replace BEFORE INSERT ON inclusion_decisions
WHEN EXISTS (SELECT 1 FROM inclusion_decisions WHERE decision_id = NEW.decision_id OR (NEW.superseded_at IS NULL AND superseded_at IS NULL AND subject_type = NEW.subject_type AND subject_id = NEW.subject_id))
BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed: inclusion_decisions (append-only, this row is already recorded)'); END;

-- Tables from 0025.
CREATE TRIGGER IF NOT EXISTS model_change_reviews_no_replace BEFORE INSERT ON model_change_reviews
WHEN EXISTS (SELECT 1 FROM model_change_reviews WHERE review_id = NEW.review_id)
BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed: model_change_reviews (append-only, this row is already recorded)'); END;
CREATE TRIGGER IF NOT EXISTS model_shadow_runs_no_replace BEFORE INSERT ON model_shadow_runs
WHEN EXISTS (SELECT 1 FROM model_shadow_runs WHERE run_id = NEW.run_id)
BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed: model_shadow_runs (append-only, this row is already recorded)'); END;
CREATE TRIGGER IF NOT EXISTS model_canary_plans_no_replace BEFORE INSERT ON model_canary_plans
WHEN EXISTS (SELECT 1 FROM model_canary_plans WHERE plan_id = NEW.plan_id)
BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed: model_canary_plans (append-only, this row is already recorded)'); END;
CREATE TRIGGER IF NOT EXISTS model_guardrail_events_no_replace BEFORE INSERT ON model_guardrail_events
WHEN EXISTS (SELECT 1 FROM model_guardrail_events WHERE event_id = NEW.event_id)
BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed: model_guardrail_events (append-only, this row is already recorded)'); END;
CREATE TRIGGER IF NOT EXISTS model_promotions_no_replace BEFORE INSERT ON model_promotions
WHEN EXISTS (SELECT 1 FROM model_promotions WHERE promotion_id = NEW.promotion_id OR version_id = NEW.version_id)
BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed: model_promotions (append-only, this row is already recorded)'); END;
CREATE TRIGGER IF NOT EXISTS model_rollbacks_no_replace BEFORE INSERT ON model_rollbacks
WHEN EXISTS (SELECT 1 FROM model_rollbacks WHERE rollback_id = NEW.rollback_id)
BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed: model_rollbacks (append-only, this row is already recorded)'); END;

-- Tables from 0034.
CREATE TRIGGER IF NOT EXISTS risk_overrides_no_replace BEFORE INSERT ON risk_overrides
WHEN EXISTS (SELECT 1 FROM risk_overrides WHERE override_id = NEW.override_id)
BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed: risk_overrides (append-only, this row is already recorded)'); END;
CREATE TRIGGER IF NOT EXISTS risk_override_audit_no_replace BEFORE INSERT ON risk_override_audit
WHEN EXISTS (SELECT 1 FROM risk_override_audit WHERE override_id = NEW.override_id)
BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed: risk_override_audit (append-only, this row is already recorded)'); END;
CREATE TRIGGER IF NOT EXISTS risk_override_events_no_replace BEFORE INSERT ON risk_override_events
WHEN EXISTS (SELECT 1 FROM risk_override_events WHERE event_id = NEW.event_id)
BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed: risk_override_events (append-only, this row is already recorded)'); END;

-- Tables from 0037.
CREATE TRIGGER IF NOT EXISTS coverage_metrics_no_replace BEFORE INSERT ON coverage_metrics
WHEN EXISTS (SELECT 1 FROM coverage_metrics WHERE snapshot_id = NEW.snapshot_id AND chain = NEW.chain AND metric = NEW.metric)
BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed: coverage_metrics (append-only, this row is already recorded)'); END;

-- Tables from 0045.
CREATE TRIGGER IF NOT EXISTS model_version_reviews_no_replace BEFORE INSERT ON model_version_reviews
WHEN EXISTS (SELECT 1 FROM model_version_reviews WHERE review_row_id = NEW.review_row_id)
BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed: model_version_reviews (append-only, this row is already recorded)'); END;
CREATE TRIGGER IF NOT EXISTS model_governance_cutover_no_replace BEFORE INSERT ON model_governance_cutover
WHEN EXISTS (SELECT 1 FROM model_governance_cutover WHERE cutover_id = NEW.cutover_id)
BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed: model_governance_cutover (append-only, this row is already recorded)'); END;

-- Writers of these five tables repeat a write on purpose (INSERT OR IGNORE, or
-- ON CONFLICT DO NOTHING). RAISE(IGNORE) keeps that: the stored row stays, the
-- statement succeeds and reports no change. INSERT OR REPLACE gets the same.
CREATE TRIGGER IF NOT EXISTS risk_snapshots_no_replace BEFORE INSERT ON risk_snapshots
WHEN EXISTS (SELECT 1 FROM risk_snapshots WHERE snapshot_id = NEW.snapshot_id)
BEGIN SELECT RAISE(IGNORE); END;
CREATE TRIGGER IF NOT EXISTS features_no_replace BEFORE INSERT ON features
WHEN EXISTS (SELECT 1 FROM features WHERE feature_id = NEW.feature_id)
BEGIN SELECT RAISE(IGNORE); END;
CREATE TRIGGER IF NOT EXISTS feature_inputs_no_replace BEFORE INSERT ON feature_inputs
WHEN EXISTS (SELECT 1 FROM feature_inputs WHERE feature_id = NEW.feature_id AND observation_id = NEW.observation_id)
BEGIN SELECT RAISE(IGNORE); END;
CREATE TRIGGER IF NOT EXISTS evidence_objects_no_replace BEFORE INSERT ON evidence_objects
WHEN EXISTS (SELECT 1 FROM evidence_objects WHERE ref = NEW.ref)
BEGIN SELECT RAISE(IGNORE); END;
CREATE TRIGGER IF NOT EXISTS model_monitoring_indicators_no_replace BEFORE INSERT ON model_monitoring_indicators
WHEN EXISTS (SELECT 1 FROM model_monitoring_indicators WHERE snapshot_id = NEW.snapshot_id AND version_id = NEW.version_id AND indicator = NEW.indicator AND window = NEW.window)
BEGIN SELECT RAISE(IGNORE); END;
-- A different object under a stored key is a conflict, not a repeat.
CREATE TRIGGER IF NOT EXISTS evidence_objects_key_taken BEFORE INSERT ON evidence_objects
WHEN EXISTS (SELECT 1 FROM evidence_objects WHERE key = NEW.key AND ref <> NEW.ref)
BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed: evidence_objects.key (append-only, this key already holds another object)'); END;
