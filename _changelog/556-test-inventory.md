## Unreleased — Test inventory, timeouts and the expected-failure register (#556, #593, #568, #84)

- **Runner (#593, #556):** a suite past its `timeout_s` (test/manifest.json)
  is stopped and reported failed as timed out, with its PASS count and last
  check; a suite killed from outside is reported as interrupted. The summary
  lists suites over their time budget and the job summary has a Seconds
  column.
- **Manifest (#556):** every test/ script classified once, with an owner
  (issue or the designated owner role), budget and timeout. `test-manifest`
  and `known-failures` now run in npm test, with 12 suites that were
  unclassified or waiting for a runner line. Validation also fails on a
  duplicate run without a reason and on a test/run.mjs registration in
  docs/contract-index.json that disagrees with the manifest.
- **Expected failures (#568):** 16 allowances, each with an exact signature,
  reviewer role (Risk owner), issue and expiry within 120 days; epics,
  unknown reviewers, bounds without a stated reason and entries naming a
  case the suite does not have fail. npm test and the job summary total
  them by cause.
- **CI (#84):** obsolete claims removed from tests.yml; the release steps
  report even after a suite failure.

`scripts/test-manifest.mjs` now reads the test registrations in
`docs/contract-index.json` as well as `test/manifest.json`:

- `registration-not-in-runner`: a registration with status `main` whose
  script is not a runner entry in the manifest.
- `registration-stale`: a registration not yet on main whose script is
  already a runner entry (the index lags the manifest).

Fixtures for both in `test/test-manifest.mjs`. Registrations requested but
not merged (for example `admin-health-ui`, `migration-readiness-scenarios`)
stay legal while they are not runner entries.
