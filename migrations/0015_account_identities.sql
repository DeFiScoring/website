-- A person can sign in before linking a wallet. Existing wallet addresses
-- remain unique and retain their exact values. Contact preferences in
-- users.email are never converted into verified sign-in identities.
--
-- Wrangler applies each migration in a transaction. Keep foreign keys on:
-- dropping users cascades immediately, even with deferred constraint checks.
-- Preserve all direct children and their dependents while replacing the two
-- wallet columns. Stage regular tables because D1 restricts TEMP tables.
-- Rehearse on a populated staging copy with space for these snapshots.
--
-- Preflight the one-owner rule in staging and production:
-- SELECT count(*) FROM (SELECT lower(wallet_address) FROM wallet_connections
--   GROUP BY lower(wallet_address) HAVING count(*) > 1);
-- Reconcile any ambiguous ownership separately before applying the migration.
-- The unique index makes concurrent claims atomic and rejects collisions
-- before any tables are copied.
CREATE UNIQUE INDEX idx_wallet_connections_owner
  ON wallet_connections (wallet_address COLLATE NOCASE);

CREATE TABLE m0015_wallet_connections AS SELECT * FROM wallet_connections;
CREATE TABLE m0015_sessions AS SELECT * FROM sessions;
CREATE TABLE m0015_subscriptions AS SELECT * FROM subscriptions;
CREATE TABLE m0015_tier_quotas AS SELECT * FROM tier_quotas;
CREATE TABLE m0015_alert_rules AS SELECT * FROM alert_rules;
CREATE TABLE m0015_alert_channels AS SELECT * FROM alert_channels;
CREATE TABLE m0015_alert_deliveries AS SELECT * FROM alert_deliveries;
CREATE TABLE m0015_admin_notes AS SELECT * FROM admin_notes;
CREATE TABLE m0015_watched_wallets AS SELECT * FROM watched_wallets;
CREATE TABLE m0015_api_keys AS SELECT * FROM api_keys;
CREATE TABLE m0015_api_key_usage AS SELECT * FROM api_key_usage;

CREATE TABLE m0015_users (
  id             TEXT PRIMARY KEY,
  primary_wallet TEXT UNIQUE,
  email          TEXT,
  display_name   TEXT,
  is_admin       INTEGER NOT NULL DEFAULT 0,
  created_at     INTEGER NOT NULL,
  last_login_at  INTEGER NOT NULL,
  suspended_at   INTEGER
);
INSERT INTO m0015_users (id, primary_wallet, email, display_name, is_admin,
                          created_at, last_login_at, suspended_at)
  SELECT id, primary_wallet, email, display_name, is_admin,
         created_at, last_login_at, suspended_at FROM users;

DROP TABLE sessions;
DROP TABLE users;
ALTER TABLE m0015_users RENAME TO users;
CREATE INDEX idx_users_primary_wallet ON users (primary_wallet);

CREATE TABLE sessions (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  wallet_address  TEXT,
  created_at      INTEGER NOT NULL,
  expires_at      INTEGER NOT NULL,
  last_seen_at    INTEGER NOT NULL,
  user_agent_hash TEXT
);
CREATE INDEX idx_sessions_user ON sessions (user_id, expires_at DESC);

-- Restore parents first. The unchanged child tables retain their indexes,
-- constraints and column order, including fields added by later migrations.
INSERT INTO wallet_connections SELECT * FROM m0015_wallet_connections;
INSERT INTO sessions SELECT * FROM m0015_sessions;
INSERT INTO subscriptions SELECT * FROM m0015_subscriptions;
INSERT INTO tier_quotas SELECT * FROM m0015_tier_quotas;
INSERT INTO alert_rules SELECT * FROM m0015_alert_rules;
INSERT INTO alert_channels SELECT * FROM m0015_alert_channels;
INSERT INTO alert_deliveries SELECT * FROM m0015_alert_deliveries;
INSERT INTO admin_notes SELECT * FROM m0015_admin_notes;
INSERT INTO watched_wallets SELECT * FROM m0015_watched_wallets;
INSERT INTO api_keys SELECT * FROM m0015_api_keys;
INSERT INTO api_key_usage SELECT * FROM m0015_api_key_usage;

DROP TABLE m0015_wallet_connections;
DROP TABLE m0015_sessions;
DROP TABLE m0015_subscriptions;
DROP TABLE m0015_tier_quotas;
DROP TABLE m0015_alert_rules;
DROP TABLE m0015_alert_channels;
DROP TABLE m0015_alert_deliveries;
DROP TABLE m0015_admin_notes;
DROP TABLE m0015_watched_wallets;
DROP TABLE m0015_api_keys;
DROP TABLE m0015_api_key_usage;

-- Unscoped pre-upgrade nonces remain valid only for regular SIWE sign-in.
ALTER TABLE siwe_nonces ADD COLUMN link_session_id TEXT;

CREATE TABLE account_identities (
  provider TEXT NOT NULL,
  subject  TEXT NOT NULL,
  user_id  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (provider, subject),
  UNIQUE (user_id, provider)
);

CREATE TABLE auth_email_challenges (
  id         TEXT PRIMARY KEY,
  email      TEXT NOT NULL,
  code_mac   TEXT NOT NULL,
  link_session_id TEXT,
  attempts   INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL
);
CREATE INDEX idx_auth_email_challenges_expires ON auth_email_challenges (expires_at);

CREATE TABLE auth_google_states (
  id         TEXT PRIMARY KEY,
  verifier   TEXT NOT NULL,
  nonce      TEXT NOT NULL,
  link_session_id TEXT,
  expires_at INTEGER NOT NULL
);
CREATE INDEX idx_auth_google_states_expires ON auth_google_states (expires_at);

CREATE TABLE auth_email_throttles (
  bucket     TEXT PRIMARY KEY,
  count      INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX idx_auth_email_throttles_expires ON auth_email_throttles (expires_at);

-- Revocation participates in the same D1 write as the unlink, including
-- when the signing session is the one removing its own secondary wallet.
CREATE TRIGGER revoke_unlinked_wallet_sessions AFTER DELETE ON wallet_connections
BEGIN
  DELETE FROM sessions WHERE user_id = OLD.user_id AND wallet_address = OLD.wallet_address COLLATE NOCASE;
END;
