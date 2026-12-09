-- 0027_roles.sql — least-privilege roles and assignments (#239)
-- ---------------------------------------------------------------------------
-- The permission matrix itself is code (worker/lib/permissions.js), rendered
-- in docs/permissions.md. These tables hold the role catalogue and who holds
-- what. NO ASSIGNMENT IS SEEDED: the designated owner makes the initial
-- mapping from today's is_admin holders through an audited grant (#243).
--
-- Enforcement follows AUTHZ_MODE (legacy | dual | roles); the default,
-- legacy, keeps the is_admin flag authoritative, so applying this migration
-- changes nobody's access. Rollback: set AUTHZ_MODE=legacy; rows are kept.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS roles (
  id          TEXT PRIMARY KEY,
  description TEXT NOT NULL
);

INSERT OR IGNORE INTO roles (id, description) VALUES
  ('owner',           'Role grants and revocations, recovery and policy'),
  ('infra_operator',  'Node/provider registry, credentials by reference, routing, traffic, quarantine'),
  ('model_publisher', 'Propose, promote and roll back model versions'),
  ('data_steward',    'Universe, corrections, source licences, evidence overrides'),
  ('analyst',         'Read console data, record dispositions'),
  ('auditor',         'Read-only audit log, history and configuration'),
  ('support',         'Customer accounts, subscriptions, alert replays and leads');

CREATE TABLE IF NOT EXISTS role_assignments (
  id           TEXT PRIMARY KEY,
  principal_id TEXT NOT NULL REFERENCES users(id),
  role_id      TEXT NOT NULL REFERENCES roles(id),
  scope_json   TEXT CHECK (scope_json IS NULL OR json_valid(scope_json)),  -- {"env":"production","chain":"ethereum"}
  status       TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','revoked','expired')),
  granted_by   TEXT NOT NULL,
  granted_at   INTEGER NOT NULL,
  expires_at   INTEGER,
  revoked_by   TEXT,
  revoked_at   INTEGER,
  reason       TEXT NOT NULL CHECK (length(trim(reason)) > 0)
);
CREATE INDEX IF NOT EXISTS idx_role_assignments_principal ON role_assignments (principal_id, status);
-- One live assignment per (principal, role, scope).
CREATE UNIQUE INDEX IF NOT EXISTS idx_role_assignments_live
  ON role_assignments (principal_id, role_id, COALESCE(scope_json, ''))
  WHERE status = 'active';
