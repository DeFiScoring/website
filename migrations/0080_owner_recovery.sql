-- 0080_owner_recovery.sql — owner recovery requests and notices (#243).
-- ---------------------------------------------------------------------------
-- Additive, and enables nothing: recovery also needs a waiting period, which
-- has no default. Until OWNER_RECOVERY_WAIT_MS is set, every step but cancel
-- answers 503 recovery_waiting_period_unset.
--
-- One open request per person, and one verified request per environment: a
-- request nobody verified must not keep out the real one. A request moves requested → verified →
-- completed, or to cancelled from either open state. Completed and cancelled
-- are terminal. The database refuses a completion that is not verified,
-- comes before the waiting period ends, or is made by the beneficiary.
--
-- No personal data: the private-record reference is stored only as a
-- sha256 digest. Notices hold fixed, credential-free text.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS owner_recovery_requests (
  id                     TEXT PRIMARY KEY,
  env                    TEXT NOT NULL,
  kind                   TEXT NOT NULL CHECK (kind IN ('lost_key','compromised_key','unavailable_owner')),
  beneficiary_id         TEXT NOT NULL REFERENCES users(id),
  subject_owner_id       TEXT NOT NULL REFERENCES users(id),
  status                 TEXT NOT NULL CHECK (status IN ('requested','verified','completed','cancelled')),
  reason                 TEXT NOT NULL CHECK (length(trim(reason)) > 0),
  record_ref_digest      TEXT NOT NULL,
  requested_at           INTEGER NOT NULL,
  wait_ms                INTEGER NOT NULL CHECK (wait_ms > 0),
  earliest_completion_at INTEGER NOT NULL,
  verified_by            TEXT,
  verified_at            INTEGER,
  verification_method    TEXT CHECK (verification_method IS NULL OR verification_method = 'private_record_check'),
  cancelled_by           TEXT,
  cancelled_at           INTEGER,
  completed_by           TEXT,
  completed_at           INTEGER,
  assignment_id          TEXT,
  CHECK (beneficiary_id <> subject_owner_id),
  CHECK (earliest_completion_at = requested_at + wait_ms),
  CHECK (verified_by IS NULL OR (verified_by <> beneficiary_id AND verified_by <> subject_owner_id)),
  CHECK (completed_by IS NULL OR (completed_by <> beneficiary_id AND completed_by <> subject_owner_id))
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_owner_recovery_open ON owner_recovery_requests(env, beneficiary_id)
  WHERE status IN ('requested','verified');
CREATE UNIQUE INDEX IF NOT EXISTS uq_owner_recovery_verified ON owner_recovery_requests(env)
  WHERE status = 'verified';

CREATE TRIGGER IF NOT EXISTS trg_owner_recovery_terminal
BEFORE UPDATE ON owner_recovery_requests
WHEN OLD.status IN ('completed','cancelled')
BEGIN
  SELECT RAISE(ABORT, 'recovery_closed');
END;

CREATE TRIGGER IF NOT EXISTS trg_owner_recovery_binding
BEFORE UPDATE ON owner_recovery_requests
WHEN NEW.env <> OLD.env OR NEW.kind <> OLD.kind OR NEW.beneficiary_id <> OLD.beneficiary_id
  OR NEW.subject_owner_id <> OLD.subject_owner_id OR NEW.record_ref_digest <> OLD.record_ref_digest
  OR NEW.requested_at <> OLD.requested_at OR NEW.wait_ms <> OLD.wait_ms OR NEW.earliest_completion_at <> OLD.earliest_completion_at
BEGIN
  SELECT RAISE(ABORT, 'recovery_binding_immutable');
END;

CREATE TRIGGER IF NOT EXISTS trg_owner_recovery_verify
BEFORE UPDATE OF status ON owner_recovery_requests
WHEN NEW.status = 'verified' AND (OLD.status <> 'requested' OR NEW.verified_by IS NULL OR NEW.verified_at IS NULL
  OR NEW.verification_method IS NULL)
BEGIN
  SELECT RAISE(ABORT, 'recovery_not_ready');
END;

CREATE TRIGGER IF NOT EXISTS trg_owner_recovery_complete
BEFORE UPDATE OF status ON owner_recovery_requests
WHEN NEW.status = 'completed' AND (OLD.status <> 'verified' OR NEW.completed_by IS NULL OR NEW.completed_at IS NULL
  OR NEW.completed_at < OLD.earliest_completion_at OR NEW.assignment_id IS NULL)
BEGIN
  SELECT RAISE(ABORT, 'recovery_not_ready');
END;

CREATE TRIGGER IF NOT EXISTS trg_owner_recovery_no_delete
BEFORE DELETE ON owner_recovery_requests
BEGIN
  SELECT RAISE(ABORT, 'recovery_closed');
END;

CREATE TABLE IF NOT EXISTS owner_recovery_notices (
  id            TEXT PRIMARY KEY,
  request_id    TEXT NOT NULL REFERENCES owner_recovery_requests(id),
  principal_id  TEXT NOT NULL REFERENCES users(id),
  body          TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  delivered_at  INTEGER,
  UNIQUE (request_id, principal_id)
);
