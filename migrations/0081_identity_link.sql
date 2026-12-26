-- 0081_identity_link.sql — verified identity link and passkeys (#238).
-- ---------------------------------------------------------------------------
-- Design: docs/architecture/verified-identity.md, option A (owner decision,
-- 2026-12-24). Additive, and enables nothing: IDENTITY_LINK_MODE is off by
-- default, and no link can be activated while its lifetime is unset.
--
-- No personal data. record_ref is an opaque reference into the private record
-- (#237); a passkey is an id and a public key. No column holds a name, an
-- address, a contact detail or a document number.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS verified_identity (
  principal_id  TEXT PRIMARY KEY REFERENCES users(id),
  record_ref    TEXT NOT NULL CHECK (length(record_ref) BETWEEN 8 AND 128 AND record_ref NOT LIKE '%@%'),
  option        TEXT NOT NULL CHECK (option IN ('passkey','second_signer','external_idp')),
  method_class  TEXT NOT NULL CHECK (method_class IN ('passkey_in_person','passkey_remote','second_signer','external_idp')),
  verifier_id   TEXT NOT NULL REFERENCES users(id),
  status        TEXT NOT NULL CHECK (status IN ('pending','active','expired','suspended','revoked')),
  verified_at   INTEGER,
  expires_at    INTEGER,
  version       INTEGER NOT NULL CHECK (version > 0),
  updated_at    INTEGER NOT NULL,
  CHECK (verifier_id <> principal_id),
  CHECK (status <> 'active' OR (verified_at IS NOT NULL AND expires_at IS NOT NULL AND expires_at > verified_at))
);

-- Revoked is final, whoever asks.
CREATE TRIGGER IF NOT EXISTS trg_verified_identity_revoked
BEFORE UPDATE ON verified_identity
WHEN OLD.status = 'revoked'
BEGIN
  SELECT RAISE(ABORT, 'identity_link_closed');
END;

-- Only a pending or a suspended link can become active.
CREATE TRIGGER IF NOT EXISTS trg_verified_identity_activate
BEFORE UPDATE OF status ON verified_identity
WHEN NEW.status = 'active' AND OLD.status NOT IN ('pending','suspended')
BEGIN
  SELECT RAISE(ABORT, 'identity_link_closed');
END;

CREATE TRIGGER IF NOT EXISTS trg_verified_identity_insert
BEFORE INSERT ON verified_identity
WHEN NEW.status <> 'pending'
BEGIN
  SELECT RAISE(ABORT, 'identity_link_closed');
END;

-- registered: made by the account, trusted for nothing. proposed: a verifier
-- matched it to the person. active: bound by an activated link.
CREATE TABLE IF NOT EXISTS principal_passkeys (
  credential_id  TEXT PRIMARY KEY,
  principal_id   TEXT NOT NULL REFERENCES users(id),
  public_key     TEXT NOT NULL,
  alg            INTEGER NOT NULL CHECK (alg IN (-7, -8)),
  sign_count     INTEGER NOT NULL DEFAULT 0,
  fingerprint    TEXT NOT NULL,
  syncable       INTEGER NOT NULL CHECK (syncable IN (0, 1)),
  session_id     TEXT NOT NULL,  -- the session that registered it (no reference: it outlives the session)
  status         TEXT NOT NULL CHECK (status IN ('registered','proposed','active','revoked')),
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_principal_passkeys_principal ON principal_passkeys (principal_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS uq_principal_passkeys_active ON principal_passkeys (principal_id) WHERE status = 'active';

-- One-use challenges, bound to the session that asked.
CREATE TABLE IF NOT EXISTS passkey_challenges (
  id            TEXT PRIMARY KEY,
  principal_id  TEXT NOT NULL REFERENCES users(id),
  session_id    TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  kind          TEXT NOT NULL CHECK (kind IN ('register','assert')),
  challenge     TEXT NOT NULL,
  expires_at    INTEGER NOT NULL,
  used_at       INTEGER
);
CREATE INDEX IF NOT EXISTS idx_passkey_challenges_principal ON passkey_challenges (principal_id);

-- Sessions in which the active passkey was used. Ends with the session.
CREATE TABLE IF NOT EXISTS passkey_sessions (
  session_id     TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  principal_id   TEXT NOT NULL REFERENCES users(id),
  credential_id  TEXT NOT NULL REFERENCES principal_passkeys(credential_id),
  asserted_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_passkey_sessions_principal ON passkey_sessions (principal_id);
