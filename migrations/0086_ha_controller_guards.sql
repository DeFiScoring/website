-- 0086_ha_controller_guards.sql — keep the replica controller's fencing state whole (#259).
-- Slot from the #200 ledger (Session 03). Needs 0083. Triggers only: no table,
-- column or row changes, and worker/lib/chain/ha-store-d1.js never trips them.
--
-- 0083 refuses a lower epoch, a delete and a second insert. Moving a row to
-- another chain id, or replacing one through UPDATE OR REPLACE, still started an
-- epoch again. An epoch given out twice lets a fenced writer back in.
CREATE TRIGGER IF NOT EXISTS trg_ha_routes_identity BEFORE UPDATE ON ha_routes
WHEN NEW.chain_id <> OLD.chain_id
BEGIN SELECT RAISE(ABORT, 'ha_routes: a row keeps its chain'); END;

-- A drain in force cannot vanish, and a finished one cannot change its ending.
CREATE TRIGGER IF NOT EXISTS trg_ha_drains_no_delete BEFORE DELETE ON ha_drains
BEGIN SELECT RAISE(ABORT, 'ha_drains: a drain ends by its state, not by removal'); END;
CREATE TRIGGER IF NOT EXISTS trg_ha_drains_identity BEFORE UPDATE ON ha_drains
WHEN NEW.chain_id <> OLD.chain_id OR NEW.instance_id <> OLD.instance_id
BEGIN SELECT RAISE(ABORT, 'ha_drains: a drain keeps its instance'); END;
CREATE TRIGGER IF NOT EXISTS trg_ha_drains_no_replace BEFORE INSERT ON ha_drains
WHEN NEW.state NOT IN ('draining', 'returned') AND EXISTS (
  SELECT 1 FROM ha_drains WHERE chain_id = NEW.chain_id AND instance_id = NEW.instance_id
    AND state <> 'draining' AND state <> NEW.state)
BEGIN SELECT RAISE(ABORT, 'ha_drains: a finished drain only reopens as draining'); END;
