## Unreleased — The test runner runs suites side by side (#1468, #556, #571)

- `npm test` runs up to four suites at a time, one per core. `TEST_JOBS=1` runs them one after another, as before. Every suite still runs, with its own process, time limit and verdict. On a 4-core machine the 443 suites on `main` took 5.6 minutes; they took about 14 before.
- Three suites change the checkout for a moment or measure time, so they still run alone. Each is listed in `test/run.mjs` with its reason.
- With several jobs, the log shows each suite's output as one block when the suite ends.
- `test/payer-ledger-do.mjs` no longer fails when the first of its 40 competing requests loses the race.
