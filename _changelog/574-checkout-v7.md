## Unreleased — Workflows: actions/checkout v7 everywhere (#574)

- attest.yml, pages.yml and the deploy verify job move from checkout v4
  (Node 20) to v7.0.1 (Node 24), the release the other workflows already
  use. No input changes. `checkout v4` leaves the pending-majors list, so a
  v4 pin coming back fails the action check.
