## Unreleased — Pro capabilities: the UI hint and the server decision agree for every plan state (#971, #774)

- `test/pro-review.mjs` runs `GET /api/v2/reports/capabilities` against `resolveCapabilities` over:
  - 12 subscription states: none, free, pro, trialing, past-due inside and after the paid period, cancel-at-period-end lapsed, canceled, plus, enterprise, incomplete, and a read failure;
  - every flag set and quota state;
  - all 15 actions.

  720 comparisons check both the decision and the denial reason. Before this, only the Free state was compared.
- New checks: a read failure or an incomplete subscription is `unknown`, never Free, and starts nothing new. Both lapse paths deny new work with the reason the UI shows. A paid plan implies no restricted action on the server.
