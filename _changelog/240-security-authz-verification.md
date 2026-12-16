## Unreleased — Security and authorization verification probes (#240, #210, #214, #238, #258, #566, #751, #779, #781, #844)

- Four fixture-only probe suites check 49 security and authorization
  criteria against the real Worker and modules:
  `test/security-authz-routes.mjs` (route-level authorization),
  `test/security-authz-identity.mjs` (sessions, OAuth, wallet proofs),
  `test/security-authz-sharing.mjs` (export, tenants, consent, recipient
  links) and `test/security-authz-control-plane.mjs` (node credentials,
  enrollment, routing, restore).
- Unmerged code is loaded only when a checkout path is given; otherwise the
  suite prints a `GAP` line.
- `docs/verification/2026-12-16-security-authz.md` records the status,
  evidence and owner of every criterion, and the defects found.
- Two suites fail on `main` on a confirmed defect (database error text in
  500 responses); they are not registered in `test/run.mjs` until it is fixed.
