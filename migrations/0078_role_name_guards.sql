-- 0078 model decisions name a role, never a person (#185).
-- Slot requested by DFS-20261224-S05 on #200. Exercised by test/role-name-guards.mjs.
--
-- Additive: triggers only. No table, column or stored row changes, and rows
-- already stored are not checked.
--
-- The library refuses an actor that is not a role name (assertRole in
-- worker/lib/model-registry.js), but a direct write could still store an email
-- or a person's name in these public records. The rule here is the same one:
-- a lowercase letter, then up to 47 lowercase letters, digits or underscores.
-- It checks the form only: a one-word lowercase name still passes, so which
-- roles exist and who holds them stays with the access rules (#117).
-- 0045's model_version_reviews already checks its own role column.

-- Tables from 0019.
CREATE TRIGGER IF NOT EXISTS model_versions_role_name BEFORE INSERT ON model_versions
WHEN (NEW.author_role IS NOT NULL AND (length(NEW.author_role) > 48 OR NEW.author_role NOT GLOB '[a-z]*' OR NEW.author_role GLOB '*[^a-z0-9_]*'))
   OR (NEW.reviewer_role IS NOT NULL AND (length(NEW.reviewer_role) > 48 OR NEW.reviewer_role NOT GLOB '[a-z]*' OR NEW.reviewer_role GLOB '*[^a-z0-9_]*'))
BEGIN SELECT RAISE(ABORT, 'model_versions: the actor must be a role name, never a person'); END;
CREATE TRIGGER IF NOT EXISTS model_transitions_role_name BEFORE INSERT ON model_transitions
WHEN (NEW.actor_role IS NOT NULL AND (length(NEW.actor_role) > 48 OR NEW.actor_role NOT GLOB '[a-z]*' OR NEW.actor_role GLOB '*[^a-z0-9_]*'))
BEGIN SELECT RAISE(ABORT, 'model_transitions: the actor must be a role name, never a person'); END;
CREATE TRIGGER IF NOT EXISTS model_gate_artifacts_role_name BEFORE INSERT ON model_gate_artifacts
WHEN (NEW.author_role IS NOT NULL AND (length(NEW.author_role) > 48 OR NEW.author_role NOT GLOB '[a-z]*' OR NEW.author_role GLOB '*[^a-z0-9_]*'))
   OR (NEW.reviewer_role IS NOT NULL AND (length(NEW.reviewer_role) > 48 OR NEW.reviewer_role NOT GLOB '[a-z]*' OR NEW.reviewer_role GLOB '*[^a-z0-9_]*'))
BEGIN SELECT RAISE(ABORT, 'model_gate_artifacts: the actor must be a role name, never a person'); END;
CREATE TRIGGER IF NOT EXISTS class_gate_events_role_name BEFORE INSERT ON class_gate_events
WHEN (NEW.actor_role IS NOT NULL AND (length(NEW.actor_role) > 48 OR NEW.actor_role NOT GLOB '[a-z]*' OR NEW.actor_role GLOB '*[^a-z0-9_]*'))
BEGIN SELECT RAISE(ABORT, 'class_gate_events: the actor must be a role name, never a person'); END;

-- Tables from 0025.
CREATE TRIGGER IF NOT EXISTS model_change_reviews_role_name BEFORE INSERT ON model_change_reviews
WHEN (NEW.reviewer_role IS NOT NULL AND (length(NEW.reviewer_role) > 48 OR NEW.reviewer_role NOT GLOB '[a-z]*' OR NEW.reviewer_role GLOB '*[^a-z0-9_]*'))
BEGIN SELECT RAISE(ABORT, 'model_change_reviews: the actor must be a role name, never a person'); END;
CREATE TRIGGER IF NOT EXISTS model_canary_plans_role_name BEFORE INSERT ON model_canary_plans
WHEN (NEW.actor_role IS NOT NULL AND (length(NEW.actor_role) > 48 OR NEW.actor_role NOT GLOB '[a-z]*' OR NEW.actor_role GLOB '*[^a-z0-9_]*'))
BEGIN SELECT RAISE(ABORT, 'model_canary_plans: the actor must be a role name, never a person'); END;
CREATE TRIGGER IF NOT EXISTS model_promotions_role_name BEFORE INSERT ON model_promotions
WHEN (NEW.actor_role IS NOT NULL AND (length(NEW.actor_role) > 48 OR NEW.actor_role NOT GLOB '[a-z]*' OR NEW.actor_role GLOB '*[^a-z0-9_]*'))
BEGIN SELECT RAISE(ABORT, 'model_promotions: the actor must be a role name, never a person'); END;
CREATE TRIGGER IF NOT EXISTS model_rollbacks_role_name BEFORE INSERT ON model_rollbacks
WHEN (NEW.actor_role IS NOT NULL AND (length(NEW.actor_role) > 48 OR NEW.actor_role NOT GLOB '[a-z]*' OR NEW.actor_role GLOB '*[^a-z0-9_]*'))
BEGIN SELECT RAISE(ABORT, 'model_rollbacks: the actor must be a role name, never a person'); END;

-- Tables from 0034.
CREATE TRIGGER IF NOT EXISTS risk_overrides_role_name BEFORE INSERT ON risk_overrides
WHEN (NEW.actor_role IS NOT NULL AND (length(NEW.actor_role) > 48 OR NEW.actor_role NOT GLOB '[a-z]*' OR NEW.actor_role GLOB '*[^a-z0-9_]*'))
BEGIN SELECT RAISE(ABORT, 'risk_overrides: the actor must be a role name, never a person'); END;
CREATE TRIGGER IF NOT EXISTS risk_override_audit_role_name BEFORE INSERT ON risk_override_audit
WHEN (NEW.actor_role IS NOT NULL AND (length(NEW.actor_role) > 48 OR NEW.actor_role NOT GLOB '[a-z]*' OR NEW.actor_role GLOB '*[^a-z0-9_]*'))
BEGIN SELECT RAISE(ABORT, 'risk_override_audit: the actor must be a role name, never a person'); END;
CREATE TRIGGER IF NOT EXISTS risk_override_events_role_name BEFORE INSERT ON risk_override_events
WHEN (NEW.actor_role IS NOT NULL AND (length(NEW.actor_role) > 48 OR NEW.actor_role NOT GLOB '[a-z]*' OR NEW.actor_role GLOB '*[^a-z0-9_]*'))
BEGIN SELECT RAISE(ABORT, 'risk_override_events: the actor must be a role name, never a person'); END;

-- Tables from 0045.
CREATE TRIGGER IF NOT EXISTS model_governance_cutover_role_name BEFORE INSERT ON model_governance_cutover
WHEN (NEW.actor_role IS NOT NULL AND (length(NEW.actor_role) > 48 OR NEW.actor_role NOT GLOB '[a-z]*' OR NEW.actor_role GLOB '*[^a-z0-9_]*'))
BEGIN SELECT RAISE(ABORT, 'model_governance_cutover: the actor must be a role name, never a person'); END;
