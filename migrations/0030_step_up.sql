-- 0030_step_up.sql — step-up for sensitive admin actions (#242)
-- ---------------------------------------------------------------------------
-- Design: docs/step-up.md. Owner: #242.
--
-- A step-up grant proves that the signed-in principal was present *now* for
-- one exact change: it is bound to principal, action and the digest of the
-- change payload, short-lived and single-use. The grant lives server-side;
-- the client only ever holds its id.
--
-- Consumption is an INSERT into step_up_consumptions inside the same D1
-- batch as the mutation and its audit row. The BEFORE INSERT trigger aborts
-- the whole batch unless the grant is verified, unexpired and bound to the
-- same principal, action and digest, so replay, cross-action and altered-
-- payload use cannot commit the change even under concurrency.
--
-- No signature, key or other secret is stored; the audit row keeps the method
-- class, verification time and a hash reference to the nonce.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS step_up_grants (
  id                   TEXT PRIMARY KEY,
  principal_id         TEXT NOT NULL,
  wallet_address       TEXT NOT NULL,
  action               TEXT NOT NULL,
  payload_digest       TEXT NOT NULL,
  method_class         TEXT NOT NULL,
  nonce                TEXT NOT NULL UNIQUE,
  statement            TEXT NOT NULL,
  status               TEXT NOT NULL DEFAULT 'challenged'
                         CHECK (status IN ('challenged','verified','consumed','cancelled')),
  challenge_issued_at  INTEGER NOT NULL,
  challenge_expires_at INTEGER NOT NULL,
  verified_at          INTEGER,
  grant_expires_at     INTEGER,
  freshness_ms         INTEGER,
  consumed_at          INTEGER
);
CREATE INDEX IF NOT EXISTS idx_step_up_grants_principal ON step_up_grants (principal_id, challenge_issued_at);

CREATE TABLE IF NOT EXISTS step_up_consumptions (
  grant_id       TEXT PRIMARY KEY REFERENCES step_up_grants(id),
  principal_id   TEXT NOT NULL,
  action         TEXT NOT NULL,
  payload_digest TEXT NOT NULL,
  consumed_at    INTEGER NOT NULL,
  request_id     TEXT
);

CREATE TRIGGER IF NOT EXISTS trg_step_up_consume_check
BEFORE INSERT ON step_up_consumptions
WHEN NOT EXISTS (
  SELECT 1 FROM step_up_grants g
   WHERE g.id = NEW.grant_id AND g.principal_id = NEW.principal_id AND g.action = NEW.action
     AND g.payload_digest = NEW.payload_digest AND g.status = 'verified'
     AND g.grant_expires_at > NEW.consumed_at
)
BEGIN
  SELECT RAISE(ABORT, 'step_up_grant_invalid');
END;

CREATE TRIGGER IF NOT EXISTS trg_step_up_consumed
AFTER INSERT ON step_up_consumptions
BEGIN
  UPDATE step_up_grants SET status = 'consumed', consumed_at = NEW.consumed_at WHERE id = NEW.grant_id;
END;

-- Binding columns never change after the challenge is issued.
CREATE TRIGGER IF NOT EXISTS trg_step_up_grants_binding_immutable
BEFORE UPDATE OF principal_id, wallet_address, action, payload_digest, nonce, statement ON step_up_grants
BEGIN
  SELECT RAISE(ABORT, 'step_up_binding_immutable');
END;

-- The audit row of a stepped-up mutation records how presence was proven.
ALTER TABLE admin_audit_log ADD COLUMN step_up_json TEXT;
