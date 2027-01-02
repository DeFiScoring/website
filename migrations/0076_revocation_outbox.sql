-- Migration 0076: revocations waiting to be written to the R2 ledger (#751, #531).
--
-- Access that was taken away must stay away after the database is restored
-- from an older copy, so each revocation is also kept outside D1 (owner
-- decision 2026-12-16). The triggers put it in this queue in the same write
-- that revokes, whichever handler did it; worker/lib/revocation-outbox.js
-- copies it to R2 and removes the row.
--
-- Nothing is queued until revocation_ledger_state has its row, which the job
-- writes the first time it runs with the ledger bucket bound. So the queue
-- does not hold ended session ids or identity subjects that nobody collects.
-- A session that had already expired is not a revocation. Additive.

CREATE TABLE IF NOT EXISTS revocation_ledger_state (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  enabled_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS revocation_outbox (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  kind        TEXT    NOT NULL CHECK (kind IN ('session', 'api_key', 'wallet_link', 'identity_link')),
  raw_id      TEXT    NOT NULL,
  user_id     TEXT    NOT NULL,
  revoked_at  INTEGER NOT NULL,
  attempts    INTEGER NOT NULL DEFAULT 0,
  last_error  TEXT
);
CREATE INDEX IF NOT EXISTS idx_revocation_outbox_user ON revocation_outbox (user_id);

CREATE TRIGGER IF NOT EXISTS trg_revocation_session AFTER DELETE ON sessions
WHEN EXISTS (SELECT 1 FROM revocation_ledger_state) AND OLD.expires_at > CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)
BEGIN
  INSERT INTO revocation_outbox (kind, raw_id, user_id, revoked_at)
  VALUES ('session', OLD.id, OLD.user_id, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER));
END;

CREATE TRIGGER IF NOT EXISTS trg_revocation_api_key AFTER UPDATE OF revoked_at ON api_keys
WHEN EXISTS (SELECT 1 FROM revocation_ledger_state) AND OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL
BEGIN
  INSERT INTO revocation_outbox (kind, raw_id, user_id, revoked_at)
  VALUES ('api_key', NEW.id, NEW.user_id, NEW.revoked_at);
END;

CREATE TRIGGER IF NOT EXISTS trg_revocation_wallet_link AFTER DELETE ON wallet_connections
WHEN EXISTS (SELECT 1 FROM revocation_ledger_state)
BEGIN
  INSERT INTO revocation_outbox (kind, raw_id, user_id, revoked_at)
  VALUES ('wallet_link', OLD.wallet_address, OLD.user_id, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER));
END;

CREATE TRIGGER IF NOT EXISTS trg_revocation_identity_link AFTER DELETE ON account_identities
WHEN EXISTS (SELECT 1 FROM revocation_ledger_state)
BEGIN
  INSERT INTO revocation_outbox (kind, raw_id, user_id, revoked_at)
  VALUES ('identity_link', OLD.provider || ':' || OLD.subject, OLD.user_id, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER));
END;
