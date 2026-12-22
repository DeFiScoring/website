-- 0063_universe_source_uses.sql — which source may feed the universe, per use (#241)
-- ---------------------------------------------------------------------------
-- Design: docs/data-contracts/universe-change.md. Owner: #241.
--
-- One row per (source, use) that a data steward has switched on or off through
-- the audited universe route (worker/handlers/admin/universe-change.js). No
-- row means the source was never enabled for that use, which reads as off.
-- Every write is committed in one batch with its admin_audit_log row (#236)
-- and a compare-and-swap on `version` through batch_guards (migration 0035),
-- so a stale write aborts the change and its audit row together.
--
-- Enabling needs a recorded licence basis and source activation
-- (lib/universe-change.js); this table records the decision, it does not
-- grant one. `use` is the closed set of lib/source-activation.js USES.
--
-- Additive: applying it enables nothing. Rollback: stop routing the handler;
-- the rows remain as history.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS universe_source_uses (
  source_id   TEXT NOT NULL REFERENCES providers(id),
  use         TEXT NOT NULL CHECK (use IN ('private_review','exported_report','public_rating','institutional_api','connected_assistant')),
  enabled     INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  licence_id  TEXT,                          -- the providers.licence_id the decision was made on
  version     INTEGER NOT NULL CHECK (version >= 1),
  updated_at  INTEGER NOT NULL,
  updated_by  TEXT NOT NULL,                 -- the principal id; the audit row carries the rest
  PRIMARY KEY (source_id, use)
);
