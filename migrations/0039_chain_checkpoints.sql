-- 0039_chain_checkpoints.sql — durable checkpoint store for the #381 checkpointer.
-- Slot claimed on #200 (Session 08, authorized by the repository owner).
-- Written only by worker/lib/chain/checkpoint-store-d1.js, one atomic batch per
-- round. The library guards every statement of a batch on the commit_id its
-- checkpoint UPDATE wrote, so a second writer for a chain writes nothing.
--
-- chain_id is the checkpointer's chain id. It does not reference chains(id):
-- simulator and fixture chains are checkpointed too.

CREATE TABLE IF NOT EXISTS chain_checkpoints (
  chain_id     TEXT PRIMARY KEY,
  number       INTEGER NOT NULL CHECK (number >= 0),
  hash         TEXT NOT NULL CHECK (length(hash) > 0),
  version      INTEGER NOT NULL CHECK (version >= 1),
  commit_id    TEXT NOT NULL,
  apply_count  INTEGER NOT NULL DEFAULT 0 CHECK (apply_count >= 0),
  updated_at   INTEGER NOT NULL
);

-- Canonical blocks at or below the checkpoint (a rewind deletes the replaced ones).
CREATE TABLE IF NOT EXISTS chain_checkpoint_blocks (
  chain_id     TEXT NOT NULL REFERENCES chain_checkpoints(chain_id),
  number       INTEGER NOT NULL CHECK (number >= 0),
  hash         TEXT NOT NULL,
  parent_hash  TEXT,
  endpoint_id  TEXT,
  attempt_id   TEXT,
  PRIMARY KEY (chain_id, number)
);

-- Canonical observations (rows of the dataset), attributed to the source.
CREATE TABLE IF NOT EXISTS chain_observations (
  chain_id     TEXT NOT NULL REFERENCES chain_checkpoints(chain_id),
  number       INTEGER NOT NULL CHECK (number >= 0),
  idx          INTEGER NOT NULL CHECK (idx >= 0),
  block_hash   TEXT NOT NULL,
  data_json    TEXT NOT NULL,
  endpoint_id  TEXT,
  attempt_id   TEXT,
  PRIMARY KEY (chain_id, number, idx)
);

-- Every (block hash, index) ever applied: the exactly-once guard across restarts.
CREATE TABLE IF NOT EXISTS chain_observations_applied (
  chain_id     TEXT NOT NULL REFERENCES chain_checkpoints(chain_id),
  block_hash   TEXT NOT NULL,
  idx          INTEGER NOT NULL CHECK (idx >= 0),
  PRIMARY KEY (chain_id, block_hash, idx)
);

-- Observations replaced by a rewind, kept for audit.
CREATE TABLE IF NOT EXISTS chain_observations_orphaned (
  chain_id     TEXT NOT NULL REFERENCES chain_checkpoints(chain_id),
  seq          INTEGER NOT NULL CHECK (seq >= 0),
  number       INTEGER NOT NULL,
  idx          INTEGER NOT NULL,
  block_hash   TEXT NOT NULL,
  data_json    TEXT NOT NULL,
  endpoint_id  TEXT,
  attempt_id   TEXT,
  PRIMARY KEY (chain_id, seq)
);

-- Checkpointer events (failover, failback, reorg, source_refused, halted, …).
CREATE TABLE IF NOT EXISTS chain_checkpoint_events (
  chain_id     TEXT NOT NULL REFERENCES chain_checkpoints(chain_id),
  seq          INTEGER NOT NULL CHECK (seq >= 0),
  event_json   TEXT NOT NULL,
  PRIMARY KEY (chain_id, seq)
);

CREATE TRIGGER IF NOT EXISTS trg_chain_obs_applied_no_update BEFORE UPDATE ON chain_observations_applied
BEGIN SELECT RAISE(ABORT, 'chain_observations_applied is append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_chain_obs_applied_no_delete BEFORE DELETE ON chain_observations_applied
BEGIN SELECT RAISE(ABORT, 'chain_observations_applied is append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_chain_obs_orphaned_no_update BEFORE UPDATE ON chain_observations_orphaned
BEGIN SELECT RAISE(ABORT, 'chain_observations_orphaned is append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_chain_obs_orphaned_no_delete BEFORE DELETE ON chain_observations_orphaned
BEGIN SELECT RAISE(ABORT, 'chain_observations_orphaned is append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_chain_cp_events_no_update BEFORE UPDATE ON chain_checkpoint_events
BEGIN SELECT RAISE(ABORT, 'chain_checkpoint_events is append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_chain_cp_events_no_delete BEFORE DELETE ON chain_checkpoint_events
BEGIN SELECT RAISE(ABORT, 'chain_checkpoint_events is append-only'); END;
