-- Populated-upgrade seed (#82, #200), applied once 0030 has run: staff role
-- assignments (0029) on users seeded at stage 0010, so 0031's last-owner
-- guards are created over existing rows and those rows are compared after
-- every later migration. One live owner, one revoked analyst grant, one
-- scoped and expiring operator grant. Synthetic values only.

INSERT INTO role_assignments (id, principal_id, role_id, scope_json, status, granted_by, granted_at, expires_at, revoked_by, revoked_at, reason) VALUES
  ('ra_fixture_owner',   'usr_admin', 'owner',          NULL,                     'active',  'bootstrap:fixture', 1767225600000, NULL,          NULL,        NULL,          'populated-upgrade fixture: designated owner'),
  ('ra_fixture_analyst', 'usr_pro',   'analyst',        NULL,                     'revoked', 'usr_admin',         1767225600000, NULL,          'usr_admin', 1767312000000, 'populated-upgrade fixture: revoked grant'),
  ('ra_fixture_infra',   'usr_pro',   'infra_operator', '{"chain_id":"fixture"}', 'active',  'usr_admin',         1767225600000, 1798761600000, NULL,        NULL,          'populated-upgrade fixture: scoped, expiring grant');
