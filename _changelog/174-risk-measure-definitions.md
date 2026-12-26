## Unreleased — one definition for each risk measure (#174, #113, #177, #249)

- `docs/data-contracts/risk-measures.md` defines eleven measures in one place: severity, model confidence, market capitalization, source coverage, creditworthiness, exit cost, exit time, expected shortfall, stress loss, event probability and calibration. Each has a unit, precision, direction, horizon, assumptions, exclusions and the reasons for withholding it.
- `test/quantity.mjs` calls the real functions and fails when a stated reason or limit is not the one the code uses.
- No API field, scale or value changes. Production parameters stay unset until their owner or reviewer sets them.
