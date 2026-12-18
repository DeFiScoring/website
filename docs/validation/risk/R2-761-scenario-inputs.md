# Test record: Risk R2 (#761), scenario-input validation

- Revision: branch `claude/gallant-clarke-365o9k-risk`, base `main` @ `cabd152a`.
- Inputs: synthetic legs, sources and times in `test/risk-scenario-inputs.mjs`. There are no addresses, holdings or real providers, and no external RPC.
- Command: `node test/risk-scenario-inputs.mjs` gives 36/36.

## Before / after (same inputs)

| Case | Before (`runScenario` on main) | After (`runScenarioAdmitted` / validator) |
|---|---|---|
| Noon run, 13:00 depth, current price | accepted; depth used | `422 inadmissible_inputs`; leg `pos_1`, `effective_after_cutoff` + `available_after_cutoff` |
| 13:00 ownership weights | no time field checked | rejected per share, leg named |
| Effective 11:00, published 12:30 | not distinguished | `available_after_cutoff` |
| Undated / source-free / unit-free | not checked at this layer | `undated` / `source_missing` / `unit_missing` |
| Two sources disagree at one time | not checked | both `conflicting` |
| Negative depth, crossed or zero quote | not checked | `negative_depth`, `invalid_quote` |
| 120% / −20% ownership | not checked | two `share_out_of_range`, total ignored |
| Observed zero depth vs no depth | both absent from the engine's view | `observed_zero` vs `missing` |
| HF 0.9999996 vs strict < 1 | breach (exact since #567) | breach; displayed `1.000000`; equality → `at_threshold`; debt 0 → `no_debt` |
| Failed loan read with stale numbers | n/a at this layer | no breach, coverage `partial`, exposure `null` when nothing read, no full-coverage language |

## Remaining exclusions
- `scenarios.js` is not changed: callers must use `runScenarioAdmitted`. Making it the only path is for the #231 owner.
- The research cases DS-53–57 are matched by the acceptance rows above. Their source document is not in the repository, so the mapping follows the issue text.
- Canonical block (`block`) is carried but not yet cross-checked against a finality policy (#208).
