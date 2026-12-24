-- 0048 critical-condition codes on risk overrides (#525), and readable dates
-- (#184). Slot allocated by session 03 on #200; moved from test/fixtures/overrides/.
--
-- Additive only: four nullable columns on risk_overrides and three insert
-- triggers. Existing rows keep NULL in every new column, i.e. no condition
-- recorded. The table is append-only, so no later update can bypass a trigger.
--
-- The vocabulary is a trigger, not a column CHECK: it is still a draft under
-- review (docs/models/critical-conditions.md), and SQLite can only change a
-- CHECK by rebuilding the table. A later migration replaces the trigger. The
-- list must equal CONDITION_CODES in worker/lib/overrides.js (test/overrides.mjs).

ALTER TABLE risk_overrides ADD COLUMN condition_code TEXT;
ALTER TABLE risk_overrides ADD COLUMN condition_evidence_type TEXT;
ALTER TABLE risk_overrides ADD COLUMN condition_evidence_ref TEXT;
ALTER TABLE risk_overrides ADD COLUMN conditions_version TEXT;

CREATE TRIGGER IF NOT EXISTS risk_overrides_condition_vocabulary BEFORE INSERT ON risk_overrides
WHEN (NEW.condition_code IS NOT NULL AND NEW.condition_code NOT IN ('confirmed_exploit','compromised_oracle','broken_backing','impaired_redemption','compromised_admin_control','bridge_failure','settlement_failure','insolvency'))
  OR (NEW.condition_evidence_type IS NOT NULL AND NEW.condition_evidence_type NOT IN ('chain_state','issuer_disclosure','curated_research'))
BEGIN
  SELECT RAISE(ABORT, 'risk_overrides: condition code or evidence type outside the vocabulary');
END;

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

-- 0034's date CHECKs compare julianday() values. julianday() is NULL for a
-- string it cannot read ('never', ''), and a CHECK whose expression is NULL
-- passes, so such a row was stored. The library already treats it as expired
-- (overrideState in worker/lib/overrides.js); this refuses it here too (#184).
CREATE TRIGGER IF NOT EXISTS risk_overrides_dates_parse BEFORE INSERT ON risk_overrides
WHEN julianday(NEW.starts_at) IS NULL OR julianday(NEW.expires_at) IS NULL OR julianday(NEW.review_by) IS NULL
BEGIN
  SELECT RAISE(ABORT, 'risk_overrides: override_dates_invalid (starts_at, expires_at and review_by must be dates)');
END;
