## Unreleased — Integration sweep: S02 release patch, account export, every test classified (#200)

Session 03 applied the shared-file requests recorded on #200 for work already on main.

- The rebuilt S02 workflow patch (#671): settle checks and schedule watch
  after a deploy, Pages consent and superseded handling, Tests result and
  Pages result jobs, and reserved paths answering 404 before the assets
  binding (#548, #555, #569, #573, #582, #78).
- Account export includes personal-feature data (#255).
- `worker/index.js` may not grow in lines or top-level functions (#532).
- 37 more suites run in `npm test`, plus two browser steps (#535, #537).
  Every `test/` script is classified in `test/manifest.json`, and an
  unclassified one now fails the suite (#556).

Unreleased — Release evidence for `main` at `580e24bb` (#200)

- `docs/release-evidence/2026-12-16-main.md`: a dated, read-only record of
  the runs, artifacts and suite results for `580e24bb`, the status of each
  release-gate issue (#77–#84, #131–#134, #548–#598) against it, the paths
  by which a skipped suite or missing artifact can still read green, and the
  owner actions left. Documentation only; no code, workflow or setting changes.

Unreleased — One report for migration slots, routes and test registration (#200)

- `scripts/integration-queue.mjs` reads the open pull requests and names slot,
  route and migration conflicts between them, the next free migration slot, and
  the test suites that still wait to be registered. It changes nothing.
- `docs/process/shared-files.md` says how to take a slot and register a suite.
- It also names two owners for one table, a changed owner for a route or table
  already on `main`, and a migration with a malformed file name. With `--merges`
  it lists the pull requests that do not merge with each other.
- Thirty-six suites that were on `main` but never ran are now part of `npm test`. Two
  of them need Python 3, which CI already has. Two needed a repair in the test
  only: a price fixture and a stale file count.
