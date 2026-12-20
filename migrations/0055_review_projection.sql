-- 0055_review_projection.sql — tenant-scoped store for qualified-review telemetry (#802).
-- Slot claimed on #200 (comment 7811467695).
--
-- Backs worker/lib/risk/review-telemetry.js (the pure event contract and fold)
-- with D1. The store module is worker/lib/risk/review-telemetry-d1.js.
--
--   review_events     validated events, as received: opaque ids, an event kind,
--                     counts and timestamps. Never customer names, addresses,
--                     balances, contact details, report text or free-form notes.
--                     (tenant, event_id) is the key, so a duplicate delivery is
--                     a no-op. Id columns accept only the contract's opaque form
--                     (<2–6 lowercase letters>_<4–40 letters or digits>), so an address
--                     or a name cannot be stored even by a direct write.
--   review_decisions  the projection, rebuilt from review_events by project().
--                     It is never written from anything else, so rebuilding from
--                     the same events gives the same rows.
--
-- Retention and deletion work on review_events, followed by a rebuild. The
-- retention period is an owner decision; it is a parameter of the store, not a
-- constant here. Additive only: new tables, no change to existing ones.

CREATE TABLE IF NOT EXISTS review_events (
  tenant             TEXT    NOT NULL CHECK (length(tenant) BETWEEN 7 AND 47 AND instr(tenant, '_') BETWEEN 3 AND 7 AND substr(tenant, 1, instr(tenant, '_') - 1) NOT GLOB '*[^a-z]*' AND substr(tenant, instr(tenant, '_') + 1) NOT GLOB '*[^A-Za-z0-9]*'),
  event_id           TEXT    NOT NULL CHECK (length(event_id) BETWEEN 1 AND 64 AND event_id NOT GLOB '*[^A-Za-z0-9_-]*'),
  type               TEXT    NOT NULL CHECK (type IN ('scope_selected','change_observed','evidence_attached','disposition','export','retrieval_verified','acknowledged','dashboard_visit','withdrawn','correction')),
  workspace          TEXT    CHECK (workspace IS NULL OR (length(workspace) BETWEEN 7 AND 47 AND instr(workspace, '_') BETWEEN 3 AND 7 AND substr(workspace, 1, instr(workspace, '_') - 1) NOT GLOB '*[^a-z]*' AND substr(workspace, instr(workspace, '_') + 1) NOT GLOB '*[^A-Za-z0-9]*')),
  review             TEXT    CHECK (review IS NULL OR (length(review) BETWEEN 7 AND 47 AND instr(review, '_') BETWEEN 3 AND 7 AND substr(review, 1, instr(review, '_') - 1) NOT GLOB '*[^a-z]*' AND substr(review, instr(review, '_') + 1) NOT GLOB '*[^A-Za-z0-9]*')),
  decision           TEXT    CHECK (decision IS NULL OR (length(decision) BETWEEN 7 AND 47 AND instr(decision, '_') BETWEEN 3 AND 7 AND substr(decision, 1, instr(decision, '_') - 1) NOT GLOB '*[^a-z]*' AND substr(decision, instr(decision, '_') + 1) NOT GLOB '*[^A-Za-z0-9]*')),
  revises            TEXT    CHECK (revises IS NULL OR (length(revises) BETWEEN 7 AND 47 AND instr(revises, '_') BETWEEN 3 AND 7 AND substr(revises, 1, instr(revises, '_') - 1) NOT GLOB '*[^a-z]*' AND substr(revises, instr(revises, '_') + 1) NOT GLOB '*[^A-Za-z0-9]*')),
  manifest           TEXT    CHECK (manifest IS NULL OR (length(manifest) BETWEEN 7 AND 47 AND instr(manifest, '_') BETWEEN 3 AND 7 AND substr(manifest, 1, instr(manifest, '_') - 1) NOT GLOB '*[^a-z]*' AND substr(manifest, instr(manifest, '_') + 1) NOT GLOB '*[^A-Za-z0-9]*')),
  manifest_permitted INTEGER CHECK (manifest_permitted IS NULL OR manifest_permitted IN (0, 1)),
  manifest_items     INTEGER CHECK (manifest_items IS NULL OR manifest_items BETWEEN 0 AND 10000),
  scope_hash         TEXT    CHECK (scope_hash IS NULL OR length(scope_hash) <= 71),
  disposition        TEXT    CHECK (disposition IS NULL OR disposition IN ('no_change','action_taken','escalated','deferred')),
  at                 TEXT    NOT NULL CHECK (length(at) BETWEEN 17 AND 24),
  recorded_at        TEXT    NOT NULL,
  PRIMARY KEY (tenant, event_id)
);
CREATE INDEX IF NOT EXISTS idx_review_events_tenant_at ON review_events (tenant, at);
CREATE INDEX IF NOT EXISTS idx_review_events_tenant_workspace ON review_events (tenant, workspace);

CREATE TABLE IF NOT EXISTS review_decisions (
  tenant          TEXT    NOT NULL,
  decision        TEXT    NOT NULL,
  workspace       TEXT,
  review          TEXT,
  manifest        TEXT,
  at              TEXT    NOT NULL,
  week            TEXT    NOT NULL,
  valid           INTEGER NOT NULL CHECK (valid IN (0, 1)),
  withdrawn       INTEGER NOT NULL CHECK (withdrawn IN (0, 1)),
  retrievable     INTEGER NOT NULL CHECK (retrievable IN (0, 1)),
  revision_count  INTEGER NOT NULL DEFAULT 0,
  rebuilt_at      TEXT    NOT NULL,
  PRIMARY KEY (tenant, decision)
);
CREATE INDEX IF NOT EXISTS idx_review_decisions_tenant_week ON review_decisions (tenant, workspace, week);
