-- 0033_chain_credentials.sql — credential references for chain sources (#210)
-- ---------------------------------------------------------------------------
-- Data contract: docs/data-contracts/chain-credentials.md. Owner: #210.
-- Slot registered on #200 (0028, 0029, 0031, 0034, 0035 are #236/#239/#243/#242/#214).
--
-- One row per credential *reference*. No column holds a credential value:
-- the value lives in the platform secret store under `secret_name` and is set
-- out of band (wrangler secret put / dashboard). The control plane only ever
-- sees a short fingerprint (fp:<8 hex of sha256>) recorded at verification.
--
-- Lifecycle per reference:
--   pending_verification ─▶ active ─▶ retiring ─▶ retired
--            │                │          │
--            └────────────────┴──────────┴──▶ revoked
-- `expired` is derived (expires_at <= now); an expired reference is never
-- resolved. Rotation keeps two valid references during overlap: the new one
-- active, the old one retiring. Revoked and retired are terminal.
--
-- Additive: nothing reads these rows until an adapter (#212/#213) resolves a
-- credential through worker/lib/chain/credentials.js.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS chain_credentials (
  ref             TEXT PRIMARY KEY CHECK (ref GLOB 'cred:?*' AND ref NOT GLOB '*[^A-Za-z0-9_.:-]*' AND length(ref) <= 96),
  endpoint_id     TEXT NOT NULL REFERENCES provider_endpoints(id),
  secret_name     TEXT NOT NULL CHECK (length(secret_name) BETWEEN 1 AND 64
                    AND secret_name GLOB '[A-Z]*' AND secret_name NOT GLOB '*[^A-Z0-9_]*'),
  env_class       TEXT NOT NULL CHECK (env_class IN ('fixture','simulator','production')),
  fingerprint     TEXT CHECK (fingerprint IS NULL OR (length(fingerprint) = 11 AND fingerprint GLOB 'fp:[0-9a-f]*'
                    AND substr(fingerprint, 4) NOT GLOB '*[^0-9a-f]*')),
  state           TEXT NOT NULL DEFAULT 'pending_verification' CHECK (state IN
                    ('pending_verification','active','retiring','retired','revoked')),
  replaces_ref    TEXT,
  created_by      TEXT NOT NULL,
  created_at      INTEGER NOT NULL,
  verified_at     INTEGER,
  activated_at    INTEGER,
  last_used_at    INTEGER,
  last_rotated_at INTEGER,
  expires_at      INTEGER,
  retired_at      INTEGER,
  revoked_at      INTEGER,
  version         INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_chain_credentials_endpoint ON chain_credentials (endpoint_id, state);
-- At most one reference per endpoint in each live state: rotation overlap is
-- exactly "one active + one pending" or "one active + one retiring".
CREATE UNIQUE INDEX IF NOT EXISTS uq_chain_credentials_active   ON chain_credentials (endpoint_id) WHERE state = 'active';
CREATE UNIQUE INDEX IF NOT EXISTS uq_chain_credentials_pending  ON chain_credentials (endpoint_id) WHERE state = 'pending_verification';
CREATE UNIQUE INDEX IF NOT EXISTS uq_chain_credentials_retiring ON chain_credentials (endpoint_id) WHERE state = 'retiring';

-- Binding fields never change after insert; a fingerprint is set once.
CREATE TRIGGER IF NOT EXISTS trg_chain_credentials_immutable
BEFORE UPDATE ON chain_credentials
WHEN NEW.ref IS NOT OLD.ref OR NEW.endpoint_id IS NOT OLD.endpoint_id OR NEW.secret_name IS NOT OLD.secret_name
  OR NEW.env_class IS NOT OLD.env_class OR NEW.created_by IS NOT OLD.created_by OR NEW.created_at IS NOT OLD.created_at
  OR NEW.replaces_ref IS NOT OLD.replaces_ref
  OR (OLD.fingerprint IS NOT NULL AND NEW.fingerprint IS NOT OLD.fingerprint)
BEGIN
  SELECT RAISE(ABORT, 'credential_immutable');
END;

-- Only the lifecycle edges above; terminal states stay terminal.
CREATE TRIGGER IF NOT EXISTS trg_chain_credentials_transition
BEFORE UPDATE OF state ON chain_credentials
WHEN NEW.state IS NOT OLD.state AND NOT (
     (OLD.state = 'pending_verification' AND NEW.state IN ('active','revoked'))
  OR (OLD.state = 'active'               AND NEW.state IN ('retiring','revoked'))
  OR (OLD.state = 'retiring'             AND NEW.state IN ('retired','revoked')))
BEGIN
  SELECT RAISE(ABORT, 'credential_transition');
END;

-- Activation needs a recorded verification.
CREATE TRIGGER IF NOT EXISTS trg_chain_credentials_activate_verified
BEFORE UPDATE OF state ON chain_credentials
WHEN NEW.state = 'active' AND OLD.state IS NOT 'active' AND (NEW.fingerprint IS NULL OR NEW.verified_at IS NULL)
BEGIN
  SELECT RAISE(ABORT, 'credential_unverified');
END;

-- References are never deleted: retired and revoked rows are the inventory's history.
CREATE TRIGGER IF NOT EXISTS trg_chain_credentials_no_delete
BEFORE DELETE ON chain_credentials
BEGIN
  SELECT RAISE(ABORT, 'credential_immutable');
END;
