# Stress-lab scenarios (#231)

Modules: `worker/lib/scenarios.js` (pure engine) and `worker/lib/decimal.js`
(exact decimal strings). Tests: `test/scenarios.mjs`. Contract version
`1.0.0`.

**Status: engine only.** The handler (`/api/v1/scenarios/*`), the
`scenario_templates` and `scenario_runs` tables, the stress-lab page, quota
wiring and the relabelling of the hard-coded "stress" charts are not part of
this slice.

## What a scenario is

A scenario is a named set of explicit shocks applied to stated exposures over
a stated horizon. It is a what-if, not a forecast, and it never carries a
probability. Every run includes the exact sentence:

> This is a what-if under the listed assumptions, not a forecast or a probability.

## Templates (version 1)

Templates are versioned and never edited in place. A retired version returns
`409 template_version_retired` with the current version. Parameter bounds and
defaults are **provisional** until #113 supplies them, and each run names the
source as `template:provisional (until #113 parameters)`.

| Template | Parameters (default, range, bounds) | Horizon |
|---|---|---|
| `peg_loss@1` | `asset_id` (`ast_…`); `discount` 0.05, range 0.02–0.1, bounds 0–1 | days 7 (1–90) |
| `liquidity_withdrawal@1` | `asset_id`; `withdrawal_fraction` 0.5, range 0.25–0.75, bounds 0–1 | days 7 (1–90) |
| `oracle_interruption@1` | `feed_id`; `mode` `deviation` or `stale`; `deviation` 0.1, range 0.05–0.2, bounds 0–0.9 | hours 24 (1–168) |

A decimal parameter is either a string (the template range applies) or
`{ value, low?, high? }`. A user-stated value without a range collapses the
range to that value. The bounds must satisfy `min ≤ low ≤ value ≤ high ≤ max`.

## Inputs (the #230 look-through shape)

`legs[]`: `{ position_id, path[] (canonical ids, held → underlying),
underlying_id?, direct, value (decimal string) | null, status, oracle_feeds?[],
lending? {collateral_value, debt_value, liquidation_threshold} }`.

- A leg is valued when its status is `observed`, `observed_zero`, `partial` or
  `stale` and it has a value. Any other leg (`unpriced`, `unknown_asset`,
  `opaque`, …) is listed in `excluded[]` and never summed. When legs are
  excluded the run is `partial`. An `opaque` leg (value known, composition
  unknown) counts in the valued denominator for shares but never matches a
  shocked asset.
- A repeated `position_id` and `path` pair is refused (400), not summed. The
  look-through already counts an underlying once, whether it is held directly
  or through a wrapper.
- Numbers (floats) are refused. Assets are named by canonical id, never by
  ticker.

`evidence.depth[asset_id]`: `{ value, as_of, source }`, the exit capacity
within the horizon (liquidity template).

## Output

`{ run_id, kind: "scenario", template, subject, as_of, horizon, status,
assumptions[], inputs {snapshot_ids[], registry_version}, results[],
affected[], excluded[], breaches[], not_modelled[], disclaimer }`.

- `results[]`: `{ metric, unit, value, low, high, range_basis, status }`. Each
  numeric result has `low ≤ value ≤ high` with a basis (the stated parameter
  range, or "exact" when no ranged parameter affects it), or
  `status: "range_not_available"` with `value: null` and a `reason`.
- `status`: `computed`, `partial` or `not_applicable` (no affected holdings,
  zero affected exposure, not an error).
- `run_id` is `scn_` followed by the first 32 hex characters of SHA-256 over
  the canonical JSON of the template, subject, as-of, horizon, resolved
  parameters, thresholds, input ids, sorted legs and evidence. The same request
  gives the same run, and so does the same request with legs in a different
  order.

## Errors

`404 unknown_template`, `409 template_version_retired`,
`400 parameter_out_of_bounds` (names the parameter and bounds),
`400 invalid_request` (names the field), and `422 insufficient_inputs` (lists
the missing evidence; no numbers are returned). `429 quota_exceeded` belongs to
the handler.

## Calculations (exact; division rounds half-even to 12 dp for shares and 6 dp for ratios)

- **Peg loss:** `affected` = sum of valued legs whose underlying is the asset.
  `value_change = −affected × discount`.
  `share_after = (affected − loss) / (total_valued − loss)`.
- **Liquidity withdrawal:** `exit_before = min(affected, depth)`.
  `exit_after = min(affected, depth × (1 − f))`.
  `illiquid_after = affected − exit_after`. Value change is not modelled.
- **Oracle interruption:** `hf = collateral × (1 − deviation) × LT / debt`,
  computed for each lending leg on the feed. A breach is `hf <` threshold
  (default 1, or `thresholds.health_factor`). In stale mode the health factor
  is `range_not_available`.
