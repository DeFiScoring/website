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
- `security-authz-routes`, `security-authz-identity` and
  `security-authz-control-plane` pass on current main and run in `npm test`.
  `security-authz-sharing` still fails (export section coverage, the usage
  ledger, and `planStillValid` throws) and stays deferred under #240.

- `test/security-authz-sharing.mjs` is repaired and now runs in the required
  suite: 38 checks that two accounts stay separate in export, deletion, the
  usage ledger and plans. It had stopped part way since the price acceptance
  and sealed-view rules changed. `pro-revocation-restore` and
  `revocation-ledger` now run there too.
- An administrative change is not saved, and no outside service is called, when the person was suspended or lost their
  staff access after the request was allowed (403 `access_ended`). Every changing admin route is tested for this.
