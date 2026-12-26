-- 0082 a validation record names roles, never a person (#185, #527).
-- Slot requested by DFS-20261224-S05 on #200. Exercised by test/role-name-guards.mjs.
--
-- Additive: one trigger. No table, column or stored row changes. 0078 guards the
-- other model decision tables; model_validations (0065) reached main after it was
-- written. The rule is the same one, and worker/lib/model-validation.js already
-- applies it, so this only refuses a direct write.
CREATE TRIGGER IF NOT EXISTS model_validations_role_name BEFORE INSERT ON model_validations
WHEN (NEW.author_role IS NOT NULL AND (length(NEW.author_role) > 48 OR NEW.author_role NOT GLOB '[a-z]*' OR NEW.author_role GLOB '*[^a-z0-9_]*'))
   OR (NEW.validator_role IS NOT NULL AND (length(NEW.validator_role) > 48 OR NEW.validator_role NOT GLOB '[a-z]*' OR NEW.validator_role GLOB '*[^a-z0-9_]*'))
BEGIN SELECT RAISE(ABORT, 'model_validations: the actor must be a role name, never a person'); END;
