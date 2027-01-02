-- PROPOSAL for #1879. Not a migration: nothing applies this file, and no
-- database has these tables. test/history-store.mjs runs it in memory.
-- It becomes a numbered migration of the Chain History database only when the
-- migration hold is lifted and the owner approves it. It never belongs to the
-- databases of the scoring Worker.

-- One row per chain: which generation is current and how far it is served.
CREATE TABLE history_heads (
  chain              TEXT PRIMARY KEY,
  start_block        INTEGER NOT NULL CHECK (start_block >= 0),
  current_generation INTEGER NOT NULL,
  next_generation    INTEGER NOT NULL,
  served_generation  INTEGER NOT NULL DEFAULT 1, -- what readers are told; changes only when served blocks were replaced
  published_number   INTEGER,            -- NULL: nothing is served
  published_hash     TEXT,
  frozen_json        TEXT,               -- set on a disagreement about a final block
  sealed             INTEGER NOT NULL DEFAULT 0 CHECK (sealed IN (0, 1)),
  CHECK ((published_number IS NULL) = (published_hash IS NULL))
);

-- One writer per lane. `forward` and `backfill` never wait for each other.
CREATE TABLE history_lanes (
  chain      TEXT NOT NULL,
  lane       TEXT NOT NULL CHECK (lane IN ('forward', 'backfill')),
  holder     TEXT NOT NULL,
  fence      INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  version    INTEGER NOT NULL DEFAULT 0,
  commit_id  TEXT,
  PRIMARY KEY (chain, lane)
);

CREATE TABLE history_generations (
  chain           TEXT NOT NULL,
  generation      INTEGER NOT NULL,
  lane            TEXT NOT NULL CHECK (lane IN ('forward', 'backfill')),
  kind            TEXT NOT NULL CHECK (kind IN ('forward', 'rewind', 'backfill')),
  base_generation INTEGER,
  state           TEXT NOT NULL CHECK (state IN ('building', 'current', 'attached', 'stale', 'abandoned')),
  from_block      INTEGER NOT NULL,
  through_block   INTEGER,               -- only a backfill has a fixed end
  anchor_hash     TEXT NOT NULL,         -- hash of the block before from_block
  revision        INTEGER NOT NULL DEFAULT 0,
  digest          TEXT,
  PRIMARY KEY (chain, generation)
);

-- The manifest. Rows are added, and only `stage` changes afterwards.
CREATE TABLE history_windows (
  chain          TEXT NOT NULL,
  generation     INTEGER NOT NULL,
  from_block     INTEGER NOT NULL,
  to_block       INTEGER NOT NULL,
  partition      INTEGER NOT NULL,
  parent_hash    TEXT NOT NULL,
  last_hash      TEXT NOT NULL,
  digest         TEXT NOT NULL,          -- SHA-256 of the canonical bytes, before gzip
  tx_count       INTEGER NOT NULL,
  receipt_count  INTEGER NOT NULL,
  log_count      INTEGER NOT NULL,
  filter_version TEXT NOT NULL,
  op_id          TEXT NOT NULL UNIQUE,
  stage          INTEGER NOT NULL DEFAULT 1 CHECK (stage IN (1, 2, 3)), -- decoded, reconciled, finalized
  PRIMARY KEY (chain, generation, from_block),
  CHECK (to_block >= from_block)
);
CREATE INDEX history_windows_open ON history_windows (chain, stage, from_block);
CREATE INDEX history_windows_digest ON history_windows (digest);

-- Which generation answers for which partition. This is the read pointer.
CREATE TABLE history_view (
  chain      TEXT NOT NULL,
  partition  INTEGER NOT NULL,
  generation INTEGER NOT NULL,
  PRIMARY KEY (chain, partition)
);

-- Work that was committed with its window and may not have been sent yet.
CREATE TABLE history_outbox (
  op_id    TEXT PRIMARY KEY,
  chain    TEXT NOT NULL,
  lane     TEXT NOT NULL,
  ref_json TEXT NOT NULL,
  state    TEXT NOT NULL CHECK (state IN ('pending', 'sent', 'settled', 'dead')),
  sent_at  INTEGER
);
CREATE INDEX history_outbox_open ON history_outbox (chain, lane, state);

CREATE TABLE history_effects (
  op_id      TEXT PRIMARY KEY,
  rows       INTEGER NOT NULL,
  commit_id  TEXT NOT NULL,
  applied_at INTEGER NOT NULL
);

-- The smallest index that shows an effect: transaction hash to its place.
-- The address, transaction and log indexes of #1880 replace it.
CREATE TABLE history_index (
  chain        TEXT NOT NULL,
  generation   INTEGER NOT NULL,
  tx_hash      TEXT NOT NULL,
  block_number INTEGER NOT NULL,
  position     INTEGER NOT NULL,
  PRIMARY KEY (chain, tx_hash, generation)
);
CREATE INDEX history_index_block ON history_index (chain, generation, block_number);

CREATE TABLE history_receipts (          -- what was decided about a dead letter or a freeze
  seq     INTEGER PRIMARY KEY AUTOINCREMENT,
  chain   TEXT NOT NULL,
  subject TEXT NOT NULL,
  actor   TEXT NOT NULL,                 -- a role, never a person's name
  reason  TEXT NOT NULL,
  outcome TEXT NOT NULL,
  at      INTEGER NOT NULL
);
CREATE TABLE history_signals (           -- answers that were refused, and why
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  chain       TEXT NOT NULL,
  kind        TEXT NOT NULL,
  detail_json TEXT NOT NULL,
  at          INTEGER NOT NULL
);
CREATE TRIGGER history_receipts_no_update BEFORE UPDATE ON history_receipts BEGIN SELECT RAISE(ABORT, 'append_only'); END;
CREATE TRIGGER history_receipts_no_delete BEFORE DELETE ON history_receipts BEGIN SELECT RAISE(ABORT, 'append_only'); END;
CREATE TRIGGER history_effects_no_update BEFORE UPDATE ON history_effects BEGIN SELECT RAISE(ABORT, 'append_only'); END;
CREATE TRIGGER history_effects_no_delete BEFORE DELETE ON history_effects BEGIN SELECT RAISE(ABORT, 'append_only'); END;
