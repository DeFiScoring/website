## Unreleased — Security suites run in every test pass (#1059)

- `npm test` now runs three security suites that were listed but not run
  (#541): `trust-register` checks the trust page statements against the code
  and processor list, `report-issue` checks that an in-app issue report can
  set only its title and body, and `error-exposure` stops new exception text
  from reaching API responses.
