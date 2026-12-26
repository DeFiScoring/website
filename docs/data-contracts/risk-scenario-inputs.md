# Scenario-input validation (`scenario-inputs/1`, #761)

`worker/lib/risk/scenario-inputs.js`, pure. Tests: `node test/risk-scenario-inputs.mjs`.

## Observation

`{ id, leg_id, kind, value?, unit, effective_at, available_at, source_id, block?, bid?, ask?, group?, holder?, read_status?, collateral_adjusted?, debt? }`.
`kind` is one of `price`, `quote`, `depth`, `ownership`, `loan`. Values are exact
decimal strings (`worker/lib/decimal.js`).

## `validateScenarioInputs(observations, { cutoff })`

An observation is admitted only if **all** of these hold at the cutoff (the decision time being replayed):

| Check | Code |
|---|---|
| has `effective_at` | `undated` |
| has `available_at` | `availability_unknown` |
| `effective_at ≤ cutoff` | `effective_after_cutoff` |
| `available_at ≤ cutoff` (published in time) | `available_after_cutoff` |
| `available_at ≥ effective_at` | `available_before_effective` |
| names a source | `source_missing` |
| names a unit (all kinds but `loan`) | `unit_missing` |
| decimal value | `not_decimal` |
| price > 0 | `invalid_price` |
| quote: bid, ask > 0 and bid ≤ ask | `invalid_quote` |
| depth ≥ 0 | `negative_depth` |
| each ownership share in [0, 1] | `share_out_of_range` |
| an ownership group sums to exactly 1 | `shares_not_one` |
| no other value for the same leg, kind, holder and effective time | `conflicting` (both rejected) |

Every applicable code is listed, and each bad observation fails on its own.
A 120% / −20% split is two `share_out_of_range` failures even though it sums to
100%. Equal values written differently (`1.00`, `1`) do not conflict. Different
effective times are not a conflict.

Per leg: `state` (`ok` / `rejected`), the codes, and `depth`:
`observed`, `observed_zero`, `missing` (no depth observation) or `rejected`
(only rejected depth). A missing or rejected depth is never zero.

## `classifyHealth({ collateral_adjusted, debt }, { threshold = "1", op = "lt" })`

Exact comparison of `collateral_adjusted` with `threshold × debt`, before any
rounding. `status`: `breach`, `at_threshold` (equality, its own status),
`clear`, `no_debt` (debt zero: no ratio). `breach` is true when strictly
below, and also at equality under `op: "le"`. `hf_display` (6 places) is only
shown, never compared: a value below 1 never displays as 1, so HF 0.9999996 is a
breach displayed as `0.999999`.

## `lendingCoverage(loans)`

A loan whose `read_status` is not `ok` is **unassessed**. Whatever numbers it
carries are ignored, it raises no breach, and the result is `coverage: partial`
with `full_coverage_language: false` and `affected_exposure_scope:
assessed_loans_only`. With nothing read, `affected_exposure` is `null`, never "0".

## `runScenarioAdmitted(request, inputs, observations)`

Validates at `request.as_of`, then calls `runScenario` (scenarios.js 2.0.0)
unchanged. Refusal: `422 inadmissible_inputs { cutoff, failures [{id, leg_id,
kind, codes}], legs }`. The success answer adds `input_validation {version,
cutoff, admitted ids}`. `scenarios.js` itself is not modified; making this the
only entry point is a coordination point with the #231 owner.

## Residual additions (S15, 2026-12-16)

Every observation needs a unit, loans included. `validateScenarioInputs(obs, { cutoff, units })` refuses a unit other than the declared one for its kind, and refuses every reading of a leg and kind that arrives in more than one unit (`unit_mismatch`). `runScenarioAdmitted` refuses with 422 `inputs_not_admitted`, listing `unbound`, when an `inputs.evidence.depth` item is not an admitted depth observation, matched on source, time and value on a leg that holds the asset.
