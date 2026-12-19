-- PROPOSED (#184 A1) — not a migration. S03 migration slot requested on #200.
--
-- Migration 0034's date CHECKs compare julianday() values. julianday() is
-- NULL for a string it cannot read ('never', '', 'soon'), and a CHECK whose
-- expression is NULL passes, so such a row is stored. The library already
-- treats it as expired (worker/lib/overrides.js overrideState, fail closed);
-- this trigger refuses it at the database as well. test/overrides.mjs runs
-- it against the real migrations.
CREATE TRIGGER IF NOT EXISTS risk_overrides_dates_parse BEFORE INSERT ON risk_overrides
WHEN julianday(NEW.starts_at) IS NULL OR julianday(NEW.expires_at) IS NULL OR julianday(NEW.review_by) IS NULL
BEGIN
  SELECT RAISE(ABORT, 'risk_overrides: override_dates_invalid (starts_at, expires_at and review_by must be dates)');
END;
