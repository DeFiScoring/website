-- 0083_ha_controller_state.sql — durable state for the replica controller (#259).
-- Slot claimed on #200 (Session 08, issuecomment-8067262920). Written for #841,
-- which merged into another branch and never reached main.
--
-- Written only by worker/lib/chain/ha-store-d1.js, one atomic batch per
-- controller action. Every statement of a batch is guarded on the fresh
-- commit_id that only the winning ha_routes write sets, so a second writer
-- for the same chain writes nothing (the checkpoint store's pattern, 0039).
--
-- chain_id is the controller's chain id. It does not reference chains(id):
-- simulator and fixture chains use the controller too.

-- One row per chain: the route the controller serves, and the fencing epoch.
CREATE TABLE IF NOT EXISTS ha_routes (
  chain_id     TEXT PRIMARY KEY,
  serving      TEXT,                                   -- connector instance id, or NULL (no eligible instance)
  epoch        INTEGER NOT NULL CHECK (epoch >= 0),
  preferred    TEXT,
  routing      TEXT NOT NULL CHECK (routing IN ('enabled', 'disabled')),
  session_seq  INTEGER NOT NULL DEFAULT 0 CHECK (session_seq >= 0),
  version      INTEGER NOT NULL CHECK (version >= 1),
  commit_id    TEXT NOT NULL,
  updated_at   INTEGER NOT NULL
);

-- Current drain (maintenance) state per connector instance. 'complete' and
-- 'cancelled' keep the instance off the route until the controller has checked
-- it like a failback; 'returned' says it did, and carries the evidence (owner
-- decision of 2026-12-26, docs/decisions/replica-failback-259.md).
CREATE TABLE IF NOT EXISTS ha_drains (
  chain_id     TEXT NOT NULL REFERENCES ha_routes(chain_id),
  instance_id  TEXT NOT NULL,
  state        TEXT NOT NULL CHECK (state IN ('draining', 'cancelled', 'complete', 'returned')),
  reason       TEXT NOT NULL CHECK (length(reason) > 0),
  requested_at INTEGER NOT NULL,
  forced       INTEGER NOT NULL DEFAULT 0 CHECK (forced IN (0, 1)),
  checkpoint_number INTEGER,                           -- with 'returned': the finalized checkpoint it was checked at
  checkpoint_hash   TEXT,                              -- and the canonical block hash it gave there
  refused      TEXT CHECK (refused IS NULL OR (refused <> '' AND state <> 'draining')), -- why the last check kept it out, or NULL
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY (chain_id, instance_id),
  CHECK ((state = 'returned') = (checkpoint_number IS NOT NULL) AND (state = 'returned') = (checkpoint_hash IS NOT NULL))
);

-- Every drain state the controller recorded, in order: requested and observed
-- state with its reason. Retained history; append-only.
CREATE TABLE IF NOT EXISTS ha_drain_events (
  chain_id     TEXT NOT NULL REFERENCES ha_routes(chain_id),
  seq          INTEGER NOT NULL CHECK (seq >= 0),
  instance_id  TEXT NOT NULL,
  state        TEXT NOT NULL CHECK (state IN ('draining', 'cancelled', 'complete', 'returned')),
  reason       TEXT NOT NULL,
  forced       INTEGER NOT NULL CHECK (forced IN (0, 1)),
  checkpoint_number INTEGER,
  checkpoint_hash   TEXT,
  refused      TEXT,
  at           INTEGER NOT NULL,
  PRIMARY KEY (chain_id, seq),
  CHECK ((state = 'returned') = (checkpoint_number IS NOT NULL) AND (state = 'returned') = (checkpoint_hash IS NOT NULL))
);

-- A fencing epoch is never reused: it can only grow.
CREATE TRIGGER IF NOT EXISTS trg_ha_routes_epoch_monotonic BEFORE UPDATE OF epoch ON ha_routes
WHEN NEW.epoch < OLD.epoch
BEGIN SELECT RAISE(ABORT, 'ha_routes.epoch never decreases'); END;

-- Session ids are never reissued: the sequence can only grow.
CREATE TRIGGER IF NOT EXISTS trg_ha_routes_seq_monotonic BEFORE UPDATE OF session_seq ON ha_routes
WHEN NEW.session_seq < OLD.session_seq
BEGIN SELECT RAISE(ABORT, 'ha_routes.session_seq never decreases'); END;

-- Without these two, removing or replacing the row would start the epoch again.
-- IGNORE, not ABORT: a writer that lost the first insert then sees no change
-- and answers version_conflict, as it does for a later version.
CREATE TRIGGER IF NOT EXISTS trg_ha_routes_no_delete BEFORE DELETE ON ha_routes
BEGIN SELECT RAISE(ABORT, 'ha_routes: a chain keeps its fencing epoch'); END;
CREATE TRIGGER IF NOT EXISTS trg_ha_routes_no_replace BEFORE INSERT ON ha_routes
WHEN EXISTS (SELECT 1 FROM ha_routes WHERE chain_id = NEW.chain_id)
BEGIN SELECT RAISE(IGNORE); END;

-- A finished drain (cancelled or complete) can only become 'returned', and only
-- a new request (draining) reopens it.
CREATE TRIGGER IF NOT EXISTS trg_ha_drains_transition BEFORE UPDATE OF state ON ha_drains
WHEN OLD.state <> 'draining' AND NEW.state NOT IN ('draining', 'returned') AND NEW.state <> OLD.state
BEGIN SELECT RAISE(ABORT, 'ha_drains: a finished drain only reopens as draining'); END;

CREATE TRIGGER IF NOT EXISTS trg_ha_drain_events_no_update BEFORE UPDATE ON ha_drain_events
BEGIN SELECT RAISE(ABORT, 'ha_drain_events is append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_ha_drain_events_no_delete BEFORE DELETE ON ha_drain_events
BEGIN SELECT RAISE(ABORT, 'ha_drain_events is append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_ha_drain_events_no_replace BEFORE INSERT ON ha_drain_events
WHEN EXISTS (SELECT 1 FROM ha_drain_events WHERE chain_id = NEW.chain_id AND seq = NEW.seq)
BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed: ha_drain_events (append-only, this row is already recorded)'); END;
