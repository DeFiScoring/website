## Unreleased — Validation residual checks: denominators, frozen calibration rule, shock membership (#772)

- `scripts/validation/outcomes.mjs` `warningMetrics` returns `denominators`. Each rate names its numerator and denominator: `missed / events` and `false_alarms / warnings` (#249).
- `scripts/validation/rare-event.mjs`: `preRegister` requires a `calibration_rule`. `registeredCalibration` calibrates under it, and `decisionRecord` refuses a result calibrated under any other rule (#772).
- `validation/lib/invariants.js` adds `accountedRanking` and `checkShockMembership`. Under each market shock, every cohort member is ranked or abstains with reasons. Members cannot silently disappear, be added or be counted twice (#250).
- Applied the reviewed #907 residual patch for #801–#808, #824 and #830–#831.
- `scripts/verification/validation-probes.mjs` runs the 50 residual checks. The record is in `docs/verification/2026-12-16-validation.md`, and the risk records gained sections on limitations and unverified claims.
- Rare-event checks no longer pass a cohort with missing dates, one incident on both sides of a split, or labels revised after they were frozen. A report withholds every score when a check fails. A synthetic report and its independent replay are archived.
