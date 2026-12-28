## Unreleased — Worker modules that nothing deployed imports are listed (#1733)

- Added: `node scripts/wiring-report.mjs` lists every file under `worker/` that no
  deployed entry point imports: 147 of 426 today. `--json` prints the same as data.
- Added: `test/fixtures/wiring/unwired.json` gives each of them a reason and an owning
  issue. 134 have no owner yet, and the test does not let that number rise.
- A module that nothing imports, an entry that is no longer true and an import whose
  path is computed at run time each fail `test/wiring-report.mjs`.
- `npm test` now runs the wiring check. Two modules left the list because the Worker uses them now.
