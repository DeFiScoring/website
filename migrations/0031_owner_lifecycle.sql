-- 0031_owner_lifecycle.sql — owner bootstrap, last-owner guard (#243)
-- ---------------------------------------------------------------------------
-- Design: docs/owner-lifecycle.md. Owner: #243.
--
-- Invariant, once an environment is bootstrapped: at least one *durable*
-- owner remains, i.e. an active, unscoped `owner` assignment with no expiry,
-- held by a principal who is not suspended. Any write that would leave none
-- (revoke, expire-by-setting-an-expiry, re-scope, delete the assignment,
-- suspend or delete the user) is aborted by a trigger with 'last_owner'. The
-- triggers run inside the writer's transaction, so two concurrent revocations
-- of the last two owners leave exactly one.
--
-- Owners whose assignment carries an expiry never count towards the
-- invariant: an owner can lapse by time only when a durable owner remains.
--
-- The bootstrap ceremony may complete once per environment (owner_bootstrap
-- keyed by environment; a second insert aborts with 'already_bootstrapped').
--
-- Note for future migrations: a rebuild of `users` or `role_assignments`
-- (CREATE … AS / DROP / RENAME) drops these triggers and must recreate them.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS owner_bootstrap (
  env           TEXT PRIMARY KEY,
  principal_id  TEXT NOT NULL REFERENCES users(id),
  assignment_id TEXT NOT NULL,
  wallet        TEXT NOT NULL,
  completed_at  INTEGER NOT NULL,
  reason        TEXT NOT NULL CHECK (length(trim(reason)) > 0),
  step_up_ref   TEXT
);

CREATE TRIGGER IF NOT EXISTS trg_owner_bootstrap_once
BEFORE INSERT ON owner_bootstrap
WHEN EXISTS (SELECT 1 FROM owner_bootstrap WHERE env = NEW.env)
BEGIN
  SELECT RAISE(ABORT, 'already_bootstrapped');
END;

CREATE TRIGGER IF NOT EXISTS trg_owner_bootstrap_immutable_upd
BEFORE UPDATE ON owner_bootstrap
BEGIN
  SELECT RAISE(ABORT, 'owner_bootstrap_immutable');
END;
CREATE TRIGGER IF NOT EXISTS trg_owner_bootstrap_immutable_del
BEFORE DELETE ON owner_bootstrap
BEGIN
  SELECT RAISE(ABORT, 'owner_bootstrap_immutable');
END;

-- An assignment stops being a durable owner.
CREATE TRIGGER IF NOT EXISTS trg_last_owner_assignment_upd
BEFORE UPDATE ON role_assignments
WHEN OLD.role_id = 'owner' AND OLD.status = 'active' AND OLD.expires_at IS NULL AND OLD.scope_json IS NULL
 AND (SELECT suspended_at FROM users WHERE id = OLD.principal_id) IS NULL
 AND NOT (NEW.role_id = 'owner' AND NEW.status = 'active' AND NEW.expires_at IS NULL AND NEW.scope_json IS NULL
          AND NEW.principal_id = OLD.principal_id)
 AND NOT EXISTS (
   SELECT 1 FROM role_assignments a JOIN users u ON u.id = a.principal_id
    WHERE a.id <> OLD.id AND a.role_id = 'owner' AND a.status = 'active'
      AND a.expires_at IS NULL AND a.scope_json IS NULL AND u.suspended_at IS NULL)
BEGIN
  SELECT RAISE(ABORT, 'last_owner');
END;

CREATE TRIGGER IF NOT EXISTS trg_last_owner_assignment_del
BEFORE DELETE ON role_assignments
WHEN OLD.role_id = 'owner' AND OLD.status = 'active' AND OLD.expires_at IS NULL AND OLD.scope_json IS NULL
 AND (SELECT suspended_at FROM users WHERE id = OLD.principal_id) IS NULL
 AND NOT EXISTS (
   SELECT 1 FROM role_assignments a JOIN users u ON u.id = a.principal_id
    WHERE a.id <> OLD.id AND a.role_id = 'owner' AND a.status = 'active'
      AND a.expires_at IS NULL AND a.scope_json IS NULL AND u.suspended_at IS NULL)
BEGIN
  SELECT RAISE(ABORT, 'last_owner');
END;

-- The principal holding the last durable owner assignment is suspended or deleted.
CREATE TRIGGER IF NOT EXISTS trg_last_owner_user_suspend
BEFORE UPDATE OF suspended_at ON users
WHEN OLD.suspended_at IS NULL AND NEW.suspended_at IS NOT NULL
 AND EXISTS (SELECT 1 FROM role_assignments WHERE principal_id = OLD.id AND role_id = 'owner' AND status = 'active'
              AND expires_at IS NULL AND scope_json IS NULL)
 AND NOT EXISTS (
   SELECT 1 FROM role_assignments a JOIN users u ON u.id = a.principal_id
    WHERE a.principal_id <> OLD.id AND a.role_id = 'owner' AND a.status = 'active'
      AND a.expires_at IS NULL AND a.scope_json IS NULL AND u.suspended_at IS NULL)
BEGIN
  SELECT RAISE(ABORT, 'last_owner');
END;

CREATE TRIGGER IF NOT EXISTS trg_last_owner_user_delete
BEFORE DELETE ON users
WHEN OLD.suspended_at IS NULL
 AND EXISTS (SELECT 1 FROM role_assignments WHERE principal_id = OLD.id AND role_id = 'owner' AND status = 'active'
              AND expires_at IS NULL AND scope_json IS NULL)
 AND NOT EXISTS (
   SELECT 1 FROM role_assignments a JOIN users u ON u.id = a.principal_id
    WHERE a.principal_id <> OLD.id AND a.role_id = 'owner' AND a.status = 'active'
      AND a.expires_at IS NULL AND a.scope_json IS NULL AND u.suspended_at IS NULL)
BEGIN
  SELECT RAISE(ABORT, 'last_owner');
END;
