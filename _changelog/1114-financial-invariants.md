## Unreleased — Internal intelligence: financial invariants and property-based testing (#1114)

- `tools/intel/finance/` adds a generic property harness for the internal intelligence system:
  - seeded generators that over-sample boundary values (`prng.js`, PRNG vendored from `test/lib/seed.mjs`);
  - conditional properties with discard accounting, per-case replay from the seed, shrinking and a counterexample register (`property.js`);
  - a mutant runner modelled on `scripts/score-mutants.mjs`, with the files, mutants and suite command injected (`mutants.js`).
- `invariants.js` states 27 invariants for the lending math: shock (collateral, debt and threshold shocks against the reference), monotonicity, bounds, the liquidation boundary, scaling, permutation, conservation, display and protocol rounding, applicability (expected outcomes for invalid input), scope netting (duplicate claims included), rounding direction and decimal rounding. Each lists its applicability assumptions. The modules under test are injected.
- The numerical reference is provisional until #1112, and the fixture source until #1113. Only synthetic fixtures are used.
- `test/intel-financial-invariants.mjs` runs every invariant 200 times against the real `worker/lib/position-math.js`, `loan-health.js` and `decimal.js`. It also tests the harness and runs 65 mutants (17 of its own, 48 from later checks), all detected in their own area.
- The properties found seven divergences in the existing modules, recorded in `docs/intel/financial-invariants.md` and the register. They include a crash when every debt leg is below 1e-8, and a threshold override that is not validated. Worker code is not changed.
- The suite is a deferred entry in `test/manifest.json`. No workflow, runner or required check changes.
- Mutants run up to four at a time, each in its own copy; the check no longer nears its 60-second limit.
- A property run with no cases, or with an unknown invariant id, is refused instead of reported as passed.
- A mutant now runs only the checks of its own area, the only ones that can count for it. The unchanged code still runs every case. The suite takes about 5 seconds instead of 16, and each mutant is caught by the same checks as before.
- The reference computes with the exact rationals of #1112, and the suite takes token amounts from the fixtures of #1113.
