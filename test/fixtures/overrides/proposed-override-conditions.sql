-- PROPOSED, not a migration. Critical-condition codes on risk overrides (#525).
-- Slot: next free after 0039, requested on #200. Exercised by test/overrides.mjs
-- against the node:sqlite D1 shim (applied after 0001-0039).
--
-- Additive only: four nullable columns on risk_overrides (append-only by
-- trigger; ADD COLUMN is unaffected) and one insert trigger. Existing rows keep
-- NULL in every new column, i.e. no condition recorded. The code list must
-- equal CONDITION_CODES in worker/lib/overrides.js (the test compares them);
-- changing the vocabulary needs a new migration.
--
-- Rollback: stop writing the columns; rows remain.

ALTER TABLE risk_overrides ADD COLUMN condition_code TEXT
  CHECK (condition_code IS NULL OR condition_code IN ('confirmed_exploit','compromised_oracle','broken_backing','impaired_redemption','compromised_admin_control','bridge_failure','settlement_failure','insolvency'));
ALTER TABLE risk_overrides ADD COLUMN condition_evidence_type TEXT
  CHECK (condition_evidence_type IS NULL OR condition_evidence_type IN ('chain_state','issuer_disclosure','curated_research'));
ALTER TABLE risk_overrides ADD COLUMN condition_evidence_ref TEXT;
ALTER TABLE risk_overrides ADD COLUMN conditions_version TEXT;

-- A condition is all four fields or none, and its evidence reference must be
-- one of the override's own evidence references (reviewed evidence only).
CREATE TRIGGER IF NOT EXISTS risk_overrides_condition_complete BEFORE INSERT ON risk_overrides
WHEN (NEW.condition_code IS NULL) <> (NEW.condition_evidence_type IS NULL)
  OR (NEW.condition_code IS NULL) <> (NEW.condition_evidence_ref IS NULL)
  OR (NEW.condition_code IS NULL) <> (NEW.conditions_version IS NULL)
  OR (NEW.condition_code IS NOT NULL AND NOT EXISTS (SELECT 1 FROM json_each(NEW.evidence_refs_json) WHERE value = NEW.condition_evidence_ref))
BEGIN
  SELECT RAISE(ABORT, 'risk_overrides: a condition needs code, evidence type, a cited evidence reference and vocabulary version');
END;
