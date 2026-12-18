-- 0056 · Portfolio membership log, removal log and wallet proof of control
-- (#844, #846). Slot claimed by DFS-20261218-S07 on #200
-- (issuecomment-7824412429). Additive only: 0041 is not changed.
--
-- The D1 home for the pure contracts in worker/lib/portfolio-membership.js
-- and worker/lib/proof-binding.js, written by worker/lib/membership-store-d1.js.
--
-- portfolio_membership_events  append-only, one row per accepted change. The
--   book's version is the highest seq; a new row must take exactly the next
--   seq, so two stale editors cannot both write (PRIMARY KEY + trigger).
--   Rows cascade with their portfolio and are never updated.
-- portfolio_membership_removals  every wallet-link removal, keyed to the
--   owner but deliberately NOT to the portfolio row, so a book restored from
--   a backup can be reconciled and a revoked link never comes back (#844
--   residual check 48). Deleting the user deletes these rows too.
-- wallet_proof_challenges  one-use, expiring challenges bound to tenant,
--   book, account, network, purpose, kind and membership generation. A
--   consumed challenge cannot be consumed again (trigger), so racing
--   completions leave exactly one winner.
-- wallet_proofs  verified proofs only. A proof can be attached to one
--   membership change, once (trigger).
--
-- Accounts are canonical ids (eip155:<chain>:<lowercase address>). No
-- signature, private key, seed phrase or raw SIWE message is stored.

CREATE TABLE IF NOT EXISTS portfolio_membership_events (
  portfolio_id  TEXT    NOT NULL REFERENCES portfolios(id) ON DELETE CASCADE,
  seq           INTEGER NOT NULL CHECK (seq >= 1),
  op            TEXT    NOT NULL CHECK (op IN ('join', 'remove', 'relink', 'correct')),
  account_id    TEXT    NOT NULL CHECK (account_id GLOB 'eip155:[0-9]*:0x*'),
  source        TEXT    CHECK (source IS NULL OR source IN ('linked', 'watched', 'imported')),
  purpose       TEXT    NOT NULL CHECK (length(purpose) > 0),
  role          TEXT    NOT NULL CHECK (length(role) > 0),
  flags_json    TEXT    NOT NULL CHECK (json_valid(flags_json) AND json_type(flags_json) = 'object'),
  proof_json    TEXT    CHECK (proof_json IS NULL OR json_valid(proof_json)),
  effective_at  INTEGER NOT NULL,
  known_at      INTEGER NOT NULL,
  actor_ref     TEXT,
  reverts       INTEGER,
  recorded_at   INTEGER NOT NULL,
  PRIMARY KEY (portfolio_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_membership_events_account ON portfolio_membership_events (portfolio_id, account_id);

CREATE TRIGGER IF NOT EXISTS portfolio_membership_events_next_seq
  BEFORE INSERT ON portfolio_membership_events
  WHEN NEW.seq <> (SELECT COALESCE(MAX(seq), 0) + 1 FROM portfolio_membership_events WHERE portfolio_id = NEW.portfolio_id)
BEGIN
  SELECT RAISE(ABORT, 'membership_stale_version');
END;
CREATE TRIGGER IF NOT EXISTS portfolio_membership_events_no_update
  BEFORE UPDATE ON portfolio_membership_events
BEGIN
  SELECT RAISE(ABORT, 'portfolio_membership_events is append-only');
END;

CREATE TABLE IF NOT EXISTS portfolio_membership_removals (
  id            TEXT    PRIMARY KEY CHECK (id GLOB 'rmv_*'),
  user_id       TEXT    NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  portfolio_id  TEXT    NOT NULL,            -- no FK: kept outside the book and its backups
  account_id    TEXT    NOT NULL CHECK (account_id GLOB 'eip155:[0-9]*:0x*'),
  seq           INTEGER NOT NULL,            -- the event that removed it
  effective_at  INTEGER NOT NULL,
  known_at      INTEGER NOT NULL,
  recorded_at   INTEGER NOT NULL,
  UNIQUE (portfolio_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_membership_removals_owner ON portfolio_membership_removals (user_id, portfolio_id, known_at);
CREATE TRIGGER IF NOT EXISTS portfolio_membership_removals_no_update
  BEFORE UPDATE ON portfolio_membership_removals
BEGIN
  SELECT RAISE(ABORT, 'portfolio_membership_removals is append-only');
END;

CREATE TABLE IF NOT EXISTS wallet_proof_challenges (
  challenge_id   TEXT    PRIMARY KEY CHECK (challenge_id GLOB 'pc_*'),
  user_id        TEXT    NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  portfolio_id   TEXT    NOT NULL REFERENCES portfolios(id) ON DELETE CASCADE,
  account_id     TEXT    NOT NULL CHECK (account_id GLOB 'eip155:[0-9]*:0x*'),
  network        TEXT    NOT NULL CHECK (network GLOB 'eip155:[0-9]*'),
  purpose        TEXT    NOT NULL CHECK (purpose IN ('monitor', 'report', 'identity')),
  kind           TEXT    NOT NULL CHECK (kind IN ('eoa', 'delegated', 'contract', 'counterfactual')),
  generation     INTEGER NOT NULL CHECK (generation >= 0),
  issued_at      INTEGER NOT NULL,
  expires_at     INTEGER NOT NULL CHECK (expires_at > issued_at),
  policy         TEXT    NOT NULL,
  statement_hash TEXT    NOT NULL,
  consumed_at    INTEGER,
  invalidated    TEXT,                       -- remove | relink when a membership change spent it
  outcome        TEXT                        -- verified, or the reason control stays unverified
);
CREATE INDEX IF NOT EXISTS idx_proof_challenges_account ON wallet_proof_challenges (portfolio_id, account_id);
CREATE TRIGGER IF NOT EXISTS wallet_proof_challenges_one_use
  BEFORE UPDATE OF consumed_at ON wallet_proof_challenges
  WHEN OLD.consumed_at IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'proof_challenge_already_used');
END;

CREATE TABLE IF NOT EXISTS wallet_proofs (
  proof_id        TEXT    PRIMARY KEY CHECK (proof_id GLOB 'prf_*'),
  challenge_id    TEXT    NOT NULL UNIQUE REFERENCES wallet_proof_challenges(challenge_id) ON DELETE CASCADE,
  user_id         TEXT    NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  portfolio_id    TEXT    NOT NULL REFERENCES portfolios(id) ON DELETE CASCADE,
  account_id      TEXT    NOT NULL,
  network         TEXT    NOT NULL,
  purpose         TEXT    NOT NULL,
  kind            TEXT    NOT NULL,
  generation      INTEGER NOT NULL,
  verified_at     INTEGER NOT NULL,
  expires_at      INTEGER NOT NULL,
  policy          TEXT    NOT NULL,
  effective_block INTEGER,
  code_hash       TEXT,
  used_at         INTEGER,
  used_seq        INTEGER
);
CREATE INDEX IF NOT EXISTS idx_wallet_proofs_account ON wallet_proofs (portfolio_id, account_id);
CREATE TRIGGER IF NOT EXISTS wallet_proofs_one_use
  BEFORE UPDATE OF used_at ON wallet_proofs
  WHEN OLD.used_at IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'wallet_proof_already_used');
END;
