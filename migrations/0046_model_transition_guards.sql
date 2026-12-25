-- 0046 model transition guards (#176, #185). Slot allocated by session 03 on
-- #200; moved from test/fixtures/models/proposed-transition-guards.sql, header
-- rewritten, SQL unchanged.
-- Exercised against the node:sqlite D1 shim by test/model-registry.mjs and test/model-change.mjs.
--
-- Recreates the edge check last recreated by 0025 and closes two gaps the
-- library already refuses but raw SQL does not:
--   1. Legacy draft → active (outside_gate = 1) only when no other version of the
--      same (family, class) ever reached active: the first registration. A later
--      legacy version is a change and goes draft → shadow → canary → active.
--   2. Rollback restore retired → active only for the version the latest rollback
--      row restores, while the withdrawn version is rolled back, AND while no
--      version of the family/class is active, AND only if the restored version has
--      not transitioned since that rollback (a stale rollback row cannot be reused
--      after a later promotion retired the restored version again).
-- Must apply after 0025. Rows already present are unaffected (BEFORE INSERT only).
--
-- Note for owners of synthetic outside-gate fixtures (test/model-history.mjs "gap-fam"):
-- rule 1 applies to every outside-gate family here, not only the live legacy ones the
-- library guards, so such a fixture must register later versions through change control.

DROP TRIGGER IF EXISTS model_transitions_valid_edge;
CREATE TRIGGER model_transitions_valid_edge
BEFORE INSERT ON model_transitions
WHEN NEW.from_state IS NOT (SELECT state FROM model_versions WHERE version_id = NEW.version_id)
  OR (NEW.from_state || '>' || NEW.to_state) NOT IN (
       'draft>shadow','draft>retired',
       'shadow>canary','shadow>draft','shadow>retired',
       'canary>active','canary>rolled_back','canary>retired',
       'active>retired','active>rolled_back')
     AND NOT (NEW.from_state = 'draft' AND NEW.to_state = 'active'
              AND (SELECT f.outside_gate FROM model_versions v JOIN model_families f ON f.family_id = v.family_id
                   WHERE v.version_id = NEW.version_id) = 1
              AND NOT EXISTS (SELECT 1 FROM model_transitions t
                              JOIN model_versions o ON o.version_id = t.version_id
                              JOIN model_versions me ON me.version_id = NEW.version_id
                              WHERE t.to_state = 'active' AND o.family_id = me.family_id
                                AND o.class_label = me.class_label AND o.version_id <> me.version_id))
     AND NOT (NEW.from_state = 'retired' AND NEW.to_state = 'active'
              AND (SELECT r.restored_version_id FROM model_rollbacks r ORDER BY r.rollback_id DESC LIMIT 1) = NEW.version_id
              AND (SELECT v.state FROM model_versions v WHERE v.version_id =
                     (SELECT r.withdrawn_version_id FROM model_rollbacks r ORDER BY r.rollback_id DESC LIMIT 1)) = 'rolled_back'
              AND NOT EXISTS (SELECT 1 FROM model_versions o JOIN model_versions me ON me.version_id = NEW.version_id
                              WHERE o.state = 'active' AND o.family_id = me.family_id AND o.class_label = me.class_label)
              AND (SELECT MAX(t.at) FROM model_transitions t WHERE t.version_id = NEW.version_id)
                  <= (SELECT r.at FROM model_rollbacks r ORDER BY r.rollback_id DESC LIMIT 1))
BEGIN SELECT RAISE(ABORT, 'model_transitions: not an allowed transition from the current state'); END;
