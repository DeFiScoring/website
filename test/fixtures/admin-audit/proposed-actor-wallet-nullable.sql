-- PROPOSED migration (not applied): admin_audit_log.actor_wallet accepts NULL (#236)
-- ---------------------------------------------------------------------------
-- Owner of the slot: S03. Requested by S09 for #236. Exercised by
-- test/admin-audit.mjs on top of the real migrations.
--
-- Why: a walletless account or a system actor has no wallet. #236 asks for
-- unknown-quantity fields to be NULL with a status, not "". Migration 0009
-- declared actor_wallet NOT NULL, and SQLite cannot drop NOT NULL in place,
-- so the table is rebuilt.
--
-- What it keeps:
--   - every row and every value, unchanged. Rows written before this
--     migration keep actor_wallet = '' so their row_hash still verifies;
--     readers show '' and NULL alike as NULL (lib/audit.js presentAuditRow).
--   - every column, in the same order, and the same CHECK constraints;
--   - the five indexes, including the UNIQUE chain_seq index;
--   - the append-only triggers (no UPDATE, no DELETE), re-created after the
--     rebuild. DROP TABLE removes them, so they must be re-created here.
--
-- After it is applied, lib/audit.js sees the column is nullable (PRAGMA
-- table_info, once per database binding) and stores and hashes NULL for a
-- missing actor wallet. Before it is applied, nothing changes.
--
-- Rollback: none needed for readers. Re-adding NOT NULL would fail on the
-- NULL rows written since; leave the column nullable.
-- ---------------------------------------------------------------------------

CREATE TABLE admin_audit_log_next (
  id            TEXT PRIMARY KEY,
  actor_id      TEXT NOT NULL,
  actor_wallet  TEXT,
  action        TEXT NOT NULL,
  target_type   TEXT,
  target_id     TEXT,
  before_json   TEXT,
  after_json    TEXT,
  ip_hash       TEXT,
  created_at    INTEGER NOT NULL,
  reason        TEXT,
  scope_env     TEXT,
  request_id    TEXT,
  outcome       TEXT CHECK (outcome IS NULL OR outcome IN ('succeeded','failed','intent')),
  completes_id  TEXT,
  criticality   TEXT CHECK (criticality IS NULL OR criticality IN ('critical','routine')),
  actor_role    TEXT,
  chain_seq     INTEGER,
  prev_hash     TEXT,
  row_hash      TEXT,
  step_up_json  TEXT
);

INSERT INTO admin_audit_log_next (id, actor_id, actor_wallet, action, target_type, target_id, before_json, after_json,
  ip_hash, created_at, reason, scope_env, request_id, outcome, completes_id, criticality, actor_role, chain_seq,
  prev_hash, row_hash, step_up_json)
SELECT id, actor_id, actor_wallet, action, target_type, target_id, before_json, after_json,
  ip_hash, created_at, reason, scope_env, request_id, outcome, completes_id, criticality, actor_role, chain_seq,
  prev_hash, row_hash, step_up_json
FROM admin_audit_log;

DROP TABLE admin_audit_log;
ALTER TABLE admin_audit_log_next RENAME TO admin_audit_log;

CREATE INDEX IF NOT EXISTS idx_admin_audit_actor ON admin_audit_log (actor_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_admin_audit_target ON admin_audit_log (target_type, target_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_admin_audit_created ON admin_audit_log (created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_admin_audit_chain_seq ON admin_audit_log (chain_seq);
CREATE INDEX IF NOT EXISTS idx_admin_audit_completes ON admin_audit_log (completes_id);

CREATE TRIGGER IF NOT EXISTS trg_admin_audit_no_update
BEFORE UPDATE ON admin_audit_log
BEGIN
  SELECT RAISE(ABORT, 'admin_audit_log_append_only');
END;

CREATE TRIGGER IF NOT EXISTS trg_admin_audit_no_delete
BEFORE DELETE ON admin_audit_log
BEGIN
  SELECT RAISE(ABORT, 'admin_audit_log_append_only');
END;
