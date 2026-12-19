## Unreleased — Internal intelligence: financial invariants and property-based testing (#1114)

- `tools/intel/finance/` adds a generic property harness for the internal intelligence system:
  - seeded generators that over-sample boundary values (`prng.js`, PRNG vendored from `test/lib/seed.mjs`);
  - conditional properties with discard accounting, per-case replay from the seed, shrinking and a counterexample register (`property.js`);
  - a mutant runner modelled on `scripts/score-mutants.mjs`, with the files, mutants and suite command injected (`mutants.js`).
- `invariants.js` states 19 invariants for the lending math: shock, monotonicity, bounds, the liquidation boundary, scaling, permutation, conservation, display and protocol rounding, applicability, scope netting, rounding direction and decimal rounding. Each lists its applicability assumptions. The modules under test are injected.
- The numerical reference is provisional until #1112, and the fixture source until #1113. Only synthetic fixtures are used.
- `test/intel-financial-invariants.mjs` runs every invariant 200 times against the real `worker/lib/position-math.js`, `loan-health.js` and `decimal.js`. It also tests the harness and runs 17 mutants, all detected in their own area.
- The properties found five divergences in the existing modules, recorded in `docs/intel/financial-invariants.md` and the register. One is a crash on dust debt (below 1e-8). Worker code is not changed.
- The suite is a deferred entry in `test/manifest.json`. No workflow, runner or required check changes.
