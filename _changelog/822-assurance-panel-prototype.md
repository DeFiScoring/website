## Unreleased — Organisation assurance panel prototype (#822)

- `prototype/risk-pro/assurance.html` is generated from `worker/lib/risk/tenant-assurance.js` on a two-tenant synthetic store. It shows:
  - role reviews;
  - sign-in and region, with unsupported options disabled;
  - the cross-tenant separation matrix over five channels;
  - key rotation and restore;
  - the portable export with exclusions;
  - the offboarding checklist;
  - states for export progress, failed verification with retry, retention hold, revocation and empty.

  No key material or digest is embedded.
- Browser checks at 390, 320 and 1440 px cover keyboard use, reflow, retry, revocation and the denied role. A shared grid rule stops wide tables from widening the page.

- The tenant guard, which no route uses yet, now asks for a current access
  review before an administrator lists or counts records, not only before a
  read. A principal with no tenant matches nothing. A restriction kind it does
  not know restricts the record.
