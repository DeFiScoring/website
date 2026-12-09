-- 0020_routing_revisions.sql — atomic node-routing revisions (#258)
-- ---------------------------------------------------------------------------
-- Contract: docs/data-contracts/routing-revisions.md. Owner: #258.
--
-- A routing policy for one scope (environment × chain × capability ×
-- workload) is an immutable revision: allocations to registry endpoints
-- *at a referenced endpoint version*, standby order, failure domains and
-- budgets. Exactly one revision per scope is active, named by the
-- routing_active pointer, which moves only by compare-and-swap in the same
-- D1 batch (one transaction) as the revision status change and its event.
--
-- Additive and inert: nothing routes from these tables until a router is
-- given a policy (worker/lib/chain/routing-policy.js); no revision is seeded.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS routing_revisions (
  id                 TEXT PRIMARY KEY,
  env                TEXT NOT NULL,
  chain_id           TEXT NOT NULL REFERENCES chains(id),
  capability         TEXT NOT NULL,
  workload           TEXT NOT NULL DEFAULT 'default',
  parent_revision_id TEXT,                                  -- active revision it was proposed against
  kind               TEXT NOT NULL DEFAULT 'change' CHECK (kind IN ('change','rollback')),
  content_json       TEXT NOT NULL CHECK (json_valid(content_json)),
  content_hash       TEXT NOT NULL,
  status             TEXT NOT NULL DEFAULT 'proposed'
                       CHECK (status IN ('proposed','approved','active','superseded','rejected')),
  proposed_by        TEXT NOT NULL,
  proposed_at        INTEGER NOT NULL,
  reason             TEXT NOT NULL CHECK (length(trim(reason)) > 0),
  idempotency_key    TEXT NOT NULL UNIQUE,
  approved_by        TEXT,
  approved_at        INTEGER,
  approval_hash      TEXT,                                  -- the content_hash the approval was given for
  approval_evidence  TEXT,
  activated_at       INTEGER,
  superseded_at      INTEGER
);
CREATE INDEX IF NOT EXISTS idx_routing_revisions_scope
  ON routing_revisions (env, chain_id, capability, workload, proposed_at);

-- Content and approval are immutable once written.
CREATE TRIGGER IF NOT EXISTS trg_routing_revisions_immutable
BEFORE UPDATE OF content_json, content_hash, env, chain_id, capability, workload, parent_revision_id, proposed_by, reason ON routing_revisions
BEGIN
  SELECT RAISE(ABORT, 'routing_revision_immutable');
END;
CREATE TRIGGER IF NOT EXISTS trg_routing_revisions_approval_once
BEFORE UPDATE OF approval_hash ON routing_revisions
WHEN OLD.approval_hash IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'routing_approval_immutable');
END;

CREATE TABLE IF NOT EXISTS routing_active (
  env         TEXT NOT NULL,
  chain_id    TEXT NOT NULL,
  capability  TEXT NOT NULL,
  workload    TEXT NOT NULL DEFAULT 'default',
  revision_id TEXT NOT NULL REFERENCES routing_revisions(id),
  version     INTEGER NOT NULL,                             -- increments on every move
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (env, chain_id, capability, workload)
);

-- Transactional outbox: every apply, rollback, rejection and approval writes
-- one event in the same batch. Durable audit (#236) consumes it.
CREATE TABLE IF NOT EXISTS routing_events (
  id           TEXT PRIMARY KEY,
  env          TEXT NOT NULL,
  chain_id     TEXT NOT NULL,
  capability   TEXT NOT NULL,
  workload     TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('proposed','approved','applied','rolled_back','rejected')),
  revision_id  TEXT NOT NULL,
  from_revision_id TEXT,
  actor_id     TEXT NOT NULL,
  reason       TEXT,
  detail_json  TEXT,
  created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_routing_events_scope ON routing_events (env, chain_id, capability, workload, created_at);
