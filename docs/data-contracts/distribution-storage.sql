-- PROPOSED tables for the /v2 API and assistant connections (#797-#800, #867).
-- Not a migration: migrations/ is closed while .github/migration-hold.json is on
-- main. When the hold ends this file becomes the next free slot, unchanged.
-- test/distribution-store-d1.mjs applies it after every migration on main.
-- Contract: docs/data-contracts/distribution-storage.md.
--
-- Additive. Nothing here stores a key, a token, an address or a value read.

-- A key or a connection somebody is about to confirm. Gone after ten minutes.
CREATE TABLE IF NOT EXISTS distribution_drafts (
  id          TEXT PRIMARY KEY CHECK (id GLOB 'kdr_*' OR id GLOB 'gpr_*'),
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body_json   TEXT NOT NULL CHECK (json_valid(body_json)),
  expires_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_distribution_drafts_user ON distribution_drafts (user_id);
CREATE INDEX IF NOT EXISTS idx_distribution_drafts_expiry ON distribution_drafts (expires_at);

CREATE TABLE IF NOT EXISTS distribution_keys (
  key_id       TEXT PRIMARY KEY CHECK (key_id GLOB 'key_*'),
  tenant       TEXT NOT NULL,
  env          TEXT NOT NULL CHECK (env IN ('sandbox','production')),
  hash         TEXT NOT NULL UNIQUE CHECK (length(hash) = 64 AND hash NOT GLOB '*[^0-9a-f]*'),
  prefix       TEXT NOT NULL CHECK (length(prefix) <= 12),
  label        TEXT NOT NULL CHECK (length(label) <= 60),
  scopes_json  TEXT NOT NULL CHECK (json_valid(scopes_json)),
  books_json   TEXT NOT NULL CHECK (json_valid(books_json)),
  created_by   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  approval_ref TEXT,
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  revoked_at   INTEGER,
  rotated_to   TEXT,
  CHECK (env = 'sandbox' OR approval_ref IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_distribution_keys_tenant ON distribution_keys (tenant, created_at);
CREATE INDEX IF NOT EXISTS idx_distribution_keys_creator ON distribution_keys (created_by);

CREATE TABLE IF NOT EXISTS distribution_grants (
  grant_id     TEXT PRIMARY KEY CHECK (grant_id GLOB 'grt_*'),
  tenant       TEXT NOT NULL,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  resource     TEXT NOT NULL,
  token_hash   TEXT NOT NULL UNIQUE CHECK (length(token_hash) = 64 AND token_hash NOT GLOB '*[^0-9a-f]*'),
  terms_json   TEXT NOT NULL CHECK (json_valid(terms_json)),  -- host, books, scopes, purpose, revisions: what the person agreed to
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  revoked_at   INTEGER,
  CHECK (expires_at > created_at AND expires_at - created_at <= 7776000000)
);
CREATE INDEX IF NOT EXISTS idx_distribution_grants_user ON distribution_grants (user_id, created_at);

-- An end is final and an agreement is not edited: only an earlier end is allowed.
CREATE TRIGGER IF NOT EXISTS distribution_keys_only_end BEFORE UPDATE ON distribution_keys
WHEN NEW.key_id IS NOT OLD.key_id OR NEW.tenant IS NOT OLD.tenant OR NEW.env IS NOT OLD.env OR NEW.hash IS NOT OLD.hash OR NEW.prefix IS NOT OLD.prefix
  OR NEW.label IS NOT OLD.label OR NEW.scopes_json IS NOT OLD.scopes_json OR NEW.books_json IS NOT OLD.books_json OR NEW.created_by IS NOT OLD.created_by
  OR NEW.approval_ref IS NOT OLD.approval_ref OR NEW.created_at IS NOT OLD.created_at OR NEW.expires_at > OLD.expires_at
  OR (OLD.revoked_at IS NOT NULL AND (NEW.revoked_at IS NULL OR NEW.revoked_at > OLD.revoked_at)) OR (OLD.rotated_to IS NOT NULL AND NEW.rotated_to IS NOT OLD.rotated_to)
BEGIN SELECT RAISE(ABORT, 'distribution_keys: a key can only be ended'); END;
CREATE TRIGGER IF NOT EXISTS distribution_grants_only_end BEFORE UPDATE ON distribution_grants
WHEN NEW.grant_id IS NOT OLD.grant_id OR NEW.tenant IS NOT OLD.tenant OR NEW.user_id IS NOT OLD.user_id OR NEW.resource IS NOT OLD.resource
  OR NEW.token_hash IS NOT OLD.token_hash OR NEW.terms_json IS NOT OLD.terms_json OR NEW.created_at IS NOT OLD.created_at OR NEW.expires_at > OLD.expires_at
  OR (OLD.revoked_at IS NOT NULL AND (NEW.revoked_at IS NULL OR NEW.revoked_at > OLD.revoked_at))
BEGIN SELECT RAISE(ABORT, 'distribution_grants: a connection can only be ended'); END;

-- Every end, in order. It has no foreign key, so it outlives the row it names, and
-- a restore applies it again. It holds opaque ids and times only.
CREATE TABLE IF NOT EXISTS distribution_revocations (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  target_id   TEXT NOT NULL CHECK (target_id GLOB 'key_*' OR target_id GLOB 'grt_*'),
  revoked_at  INTEGER,
  expires_at  INTEGER,
  rotated_to  TEXT,
  CHECK ((revoked_at IS NULL) <> (expires_at IS NULL))
);
CREATE INDEX IF NOT EXISTS idx_distribution_revocations_target ON distribution_revocations (target_id);
CREATE TRIGGER IF NOT EXISTS distribution_revocations_no_update BEFORE UPDATE ON distribution_revocations
BEGIN SELECT RAISE(ABORT, 'distribution_revocations is append-only'); END;
CREATE TRIGGER IF NOT EXISTS distribution_revocations_no_delete BEFORE DELETE ON distribution_revocations
BEGIN SELECT RAISE(ABORT, 'distribution_revocations is append-only'); END;

-- One row per counted call or billed batch row. ref makes a repeat count once.
CREATE TABLE IF NOT EXISTS distribution_usage (
  quota_id  TEXT NOT NULL,
  day       TEXT NOT NULL CHECK (day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  n         INTEGER NOT NULL CHECK (n >= 0),
  PRIMARY KEY (quota_id, day)
) WITHOUT ROWID;

-- What left the account through a connection. Deleted after 90 days (owner decision S06-4).
CREATE TABLE IF NOT EXISTS distribution_activity (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  grant_id  TEXT NOT NULL REFERENCES distribution_grants(grant_id) ON DELETE CASCADE,
  at        INTEGER NOT NULL,
  host      TEXT NOT NULL,
  method    TEXT,
  tool      TEXT,
  outcome   TEXT NOT NULL,
  fields    INTEGER NOT NULL CHECK (fields >= 0),
  ref       TEXT
);
CREATE INDEX IF NOT EXISTS idx_distribution_activity_grant ON distribution_activity (grant_id, at);
CREATE INDEX IF NOT EXISTS idx_distribution_activity_at ON distribution_activity (at);

-- Batches (#799). A row's outcome, its charge and the cursor change together.
CREATE TABLE IF NOT EXISTS distribution_batches (
  job_id           TEXT PRIMARY KEY CHECK (job_id GLOB 'bat_*'),
  tenant           TEXT NOT NULL,
  user_id          TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key_id           TEXT NOT NULL,
  env              TEXT NOT NULL CHECK (env IN ('sandbox','production')),
  idempotency_key  TEXT NOT NULL,
  request_hash     TEXT NOT NULL,
  recipient        TEXT,
  state            TEXT NOT NULL CHECK (state IN ('queued','running','complete','cancelled')),
  cursor           INTEGER NOT NULL DEFAULT 0 CHECK (cursor >= 0),
  total            INTEGER NOT NULL CHECK (total BETWEEN 1 AND 100),
  as_of            INTEGER NOT NULL,
  expires_at       INTEGER NOT NULL,
  UNIQUE (tenant, env, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_distribution_batches_expiry ON distribution_batches (expires_at);
CREATE INDEX IF NOT EXISTS idx_distribution_batches_user ON distribution_batches (user_id);
CREATE TABLE IF NOT EXISTS distribution_batch_rows (
  job_id       TEXT NOT NULL REFERENCES distribution_batches(job_id) ON DELETE CASCADE,
  i            INTEGER NOT NULL CHECK (i >= 0),
  kind         TEXT NOT NULL,
  subject      TEXT NOT NULL,
  outcome      TEXT,
  code         TEXT,
  billed       INTEGER NOT NULL DEFAULT 0 CHECK (billed IN (0, 1)),
  commit_id    TEXT,
  result_json  TEXT CHECK (result_json IS NULL OR json_valid(result_json)),
  PRIMARY KEY (job_id, i),
  CHECK (billed = 0 OR outcome IN ('good','partial'))
) WITHOUT ROWID;

-- One receipt per event and customer (#799). It says what happened, never the content.
CREATE TABLE IF NOT EXISTS distribution_deliveries (
  tenant       TEXT NOT NULL,
  event_id     TEXT NOT NULL CHECK (event_id GLOB 'evt_*'),
  attempts     INTEGER NOT NULL DEFAULT 0,
  disposition  TEXT CHECK (disposition IN ('delivered','retry_scheduled','dead_letter','suppressed_strict','fixture_delivered')),
  next_at      INTEGER NOT NULL,
  lease_until  INTEGER,
  history_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(history_json)),
  PRIMARY KEY (tenant, event_id)
) WITHOUT ROWID;
