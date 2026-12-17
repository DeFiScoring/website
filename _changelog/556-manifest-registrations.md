## Unreleased — Test manifest checks contract-index registrations (#556)

`scripts/test-manifest.mjs` now reads the test registrations in
`docs/contract-index.json` as well as `test/manifest.json`:

- `registration-not-in-runner`: a registration with status `main` whose
  script is not a runner entry in the manifest.
- `registration-stale`: a registration not yet on main whose script is
  already a runner entry (the index lags the manifest).

Fixtures for both in `test/test-manifest.mjs`. Registrations requested but
not merged (for example `admin-health-ui`, `migration-readiness-scenarios`)
stay legal while they are not runner entries.
