## Unreleased — record owner decisions for cohort expansion and the data licence (#170, #195)

Owner decisions of 15 Dec 2026.

- **#170.**
  - The cohort grows in steps of 25 → 50 → 100, and each step needs 7 consecutive daily snapshots that meet every gate. Thresholds stay unset until the #169 baseline exists, then are proposed from it for approval.
  - `worker/lib/cohort-expansion.js` adds `RECORDED_STEPS`, `RECORDED_MIN_PERIODS`, `PERIOD`, `nextStep` and `evaluateStep`, which refuses with `step-not-recorded`, `no-further-step` or `periods-not-consecutive`. `evaluateGates` is unchanged.
  - `test/cohort-expansion.mjs`: 36/36 (12 new checks).
  - Docs: `docs/methodology/cohort-expansion.md`.
- **#195.** Deferred: M1 publishes only fields permitted today, and live caps and ranks stay withheld with reason `licence`. Recorded in `docs/data-contracts/licence-classes.md`.

No migration, no change to `test/run.mjs` or `worker/index.js`.
