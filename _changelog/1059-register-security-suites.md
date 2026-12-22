## Unreleased — Security suites run in every test pass (#1059)

- `npm test` now runs three security suites that were listed but not run
  (#541): `trust-register` checks the trust page statements against the code
  and processor list, `report-issue` checks that an in-app issue report can
  set only its title and body, and `error-exposure` stops new exception text
  from reaching API responses.
- With `error-exposure` in the runner, two places added while the suite was
  deferred are closed: the evidence not-found reply keeps its published
  sentence, and a refused look-through save returns `invalid_row` with the
  exception text in the server log.
- The Worker entry ledger records the three account-deletion lines that
  landed on `main` after the extraction ceiling of 2964 lines.
