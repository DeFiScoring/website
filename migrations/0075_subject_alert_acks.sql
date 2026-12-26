-- 0075 · Acknowledgement of a subject alert (#721, #811).
-- One row per alert, written once: the time the account's owner said "seen".
-- The event itself (0071) is never changed. Additive; nothing reads it unless
-- ACCOUNT_RISK_API_ENABLED is "true".

CREATE TABLE IF NOT EXISTS subject_alert_acks (
  event_id  TEXT PRIMARY KEY REFERENCES subject_alert_events(id) ON DELETE CASCADE,
  user_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  at        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_subject_alert_acks_user ON subject_alert_acks (user_id);
CREATE TRIGGER IF NOT EXISTS trg_subject_alert_acks_no_update
BEFORE UPDATE ON subject_alert_acks
BEGIN
  SELECT RAISE(ABORT, 'subject_alert_acks_append_only');
END;
