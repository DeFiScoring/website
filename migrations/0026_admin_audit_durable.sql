-- 0026_admin_audit_durable.sql — durable, attributable admin audit (#236)
-- ---------------------------------------------------------------------------
-- Additive. Existing rows stay valid and are shown as "not recorded" for the
-- new fields; nothing is backfilled with guesses.
--
--   reason       why (required for critical actions, enforced in lib/audit.js)
--   scope_env    environment the change applied to (production/staging/…)
--   request_id   correlation id of the HTTP request
--   outcome      succeeded | failed | intent (external effect pending)
--   completes_id the intent row a succeeded/failed row completes
--   criticality  critical | routine (lib/audit.js ACTIONS)
--   actor_role   role in force (#239); NULL until roles exist
--   chain_seq / prev_hash / row_hash  tamper-evidence hash chain
--
-- Append-only: UPDATE and DELETE on admin_audit_log are refused by trigger.
-- The daily retention prune never touches this table; audit rows are kept
-- for the life of the service (docs/admin-audit.md).
-- ---------------------------------------------------------------------------
ALTER TABLE admin_audit_log ADD COLUMN reason       TEXT;
ALTER TABLE admin_audit_log ADD COLUMN scope_env    TEXT;
ALTER TABLE admin_audit_log ADD COLUMN request_id   TEXT;
ALTER TABLE admin_audit_log ADD COLUMN outcome      TEXT CHECK (outcome IS NULL OR outcome IN ('succeeded','failed','intent'));
ALTER TABLE admin_audit_log ADD COLUMN completes_id TEXT;
ALTER TABLE admin_audit_log ADD COLUMN criticality  TEXT CHECK (criticality IS NULL OR criticality IN ('critical','routine'));
ALTER TABLE admin_audit_log ADD COLUMN actor_role   TEXT;
ALTER TABLE admin_audit_log ADD COLUMN chain_seq    INTEGER;
ALTER TABLE admin_audit_log ADD COLUMN prev_hash    TEXT;
ALTER TABLE admin_audit_log ADD COLUMN row_hash     TEXT;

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
