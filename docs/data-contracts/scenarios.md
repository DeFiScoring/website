# Stress-lab scenarios (#231)

Modules: `worker/lib/scenarios.js` (pure engine) and `worker/lib/decimal.js`
(exact decimal strings). Tests: `test/scenarios.mjs`. Contract version
`2.0.0`.

**2.0.0 (#567, 2026-12-14).** Three changes from 1.0.0, all visible in output:

1. Legs are put in canonical order (`position_id`, then `path`) before any
   template runs, so results, breaches, `affected`, `excluded` and every
   `insufficient_inputs` / `invalid_request` detail are independent of input
   order, not only `run_id`.
2. A share whose denominator is zero is `status: "not_defined"`, `value: null`,
   with a `reason`. It is not thrown and not reported as `"0"`.
3. Lending breaches are classified on exact amounts (owner decision,
   2026-12-14). The displayed health factor is still rounded to 6 dp, so a
   ratio shown as `1` can be a breach.

`contract_version` is now part of the `run_id` hash, so a 1.0.0 run and a
2.0.0 run of the same request have different ids. Earlier runs are not
rewritten.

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
- A result whose quantity has no value, because its denominator is zero, is
  `{ status: "not_defined", value: null, low: null, high: null,
  range_basis: null, reason }`. When only one bound's denominator is zero,
  the result keeps its value and the other bound, sets that bound to `null`,
  and names it in `undefined_bounds: ["low" | "high"]` with the `reason`.
  Reasons start with `zero_valued_exposure`.
- `status`: `computed`, `partial` or `not_applicable` (no affected holdings,
  zero affected exposure, not an error). A sole zero-valued holding in the
  shocked asset is `not_applicable`, with `affected_exposure` `"0"` and both
  shares `not_defined`.
- `run_id` is `scn_` followed by the first 32 hex characters of SHA-256 over
  the canonical JSON of the contract version, template, subject, as-of,
  horizon, resolved parameters, thresholds, input ids, sorted legs and
  evidence. The same request gives the same run, byte for byte, and so does
  the same request with legs in any other order. `test/scenarios.mjs` checks
  every ordering of three legs for each template and both oracle modes.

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
  `share_before = affected / total_valued`. Either share is `not_defined`
  when its denominator is zero: a sole zero-valued holding, or a 100% discount
  on a portfolio held wholly in the shocked asset. An undefined share is never
  compared with `thresholds.concentration_share`.
- **Holdings with debt (peg loss and price moves, 2026-12-24):** a leg's `value` is net,
  but a price move acts on the whole collateral. For a lending leg the change is
  `collateral_value × fraction`, and the debt is held constant, as in oracle
  interruption. The debt asset is not recorded, so a move in it is not modelled.
  Such a run carries the assumption `debt_held_constant`, shows `shocked_value`
  on the leg, and can end below zero. `affected` in the formulas above is then
  the net value and the loss is taken on the shocked amount. A share is
  `not_defined` when no positive net value is left. A leg whose value is not
  collateral minus debt is excluded with `lending_fields_do_not_reconcile`.
  Runs without debt, and their ids, are unchanged.
- **Liquidity withdrawal:** `exit_before = min(affected, depth)`.
  `exit_after = min(affected, depth × (1 − f))`.
  `illiquid_after = affected − exit_after`. Value change is not modelled.
- **Oracle interruption:** `hf = collateral × (1 − deviation) × LT / debt`,
  computed for each lending leg on the feed and **displayed** rounded to 6 dp.
  A breach is classified on exact amounts, before any rounding:
  `collateral × (1 − deviation) × LT < threshold × debt` (threshold default 1,
  or `thresholds.health_factor`). Each breach carries that rule as `rule`.
  `positions_breaching` low, value and high apply the same rule at the low,
  stated and high deviation. Example: collateral 1250, deviation 0.1, LT 0.8
  (adjusted 900). Debt 900 is no breach; debt 900.00036 is a breach although
  its ratio is shown as `1`. A template that replicates a specific protocol
  must use that protocol's own integer rules instead. In stale mode the health
  factor is `range_not_available`.

## Dependency and price shocks (#519, contract 2.1.0)

Module: `worker/lib/scenario-shocks.js`. Tests: `test/scenarios.mjs`, the #519
section. The three templates above, their data and their 2.0.0 runs are
unchanged. The new runs report `contract_version: "2.1.0"`. They extend the
2.0.0 run document additively with `shocks[]`, `affected_nodes[]`,
`assumptions[].class`, `recovery` and, for a composite, `attribution[]` and
`conservation`. **Status: engine only**, like the rest of this contract: the
handler, tables, quota and page stay with #231.

### Templates (version 1)

The generated assumptions page for each template version is
[`scenario-assumptions.md`](scenario-assumptions.md). `test/scenarios.mjs`
fails if that file differs from `assumptionsDocument()`, so the page always
shows the data the engine reads.

| Template | Affected holdings, from recorded edges | Effect |
|---|---|---|
| `bridge_failure@1` | legs with a path node that has a current `depends_on` edge, `dependency_type: bridge`, to `bridge_id` | `markdown` (a stated fraction) or `non_transferable` (value change not modelled) |
| `issuer_unavailability@1` | `role: issuer`: `issued_by` or `depends_on:issuer` to `entity_id`. `role: custodian`: `custodied_by` or `depends_on:custodian` | non-redeemable; value change only when a `discount` is stated |
| `network_halt@1` | `settles_on` to `network_id` (`col_`), from a path node or the leg's `deployment_id` | immobile for `halt_hours`; value change only when a `discount` is stated |
| `price_shock@1` | legs whose underlying is in `classes` (from `asset_meta`) or named in `asset_ids` | `direction` × `magnitude`. Pegged assets are excluded unless named, and listed in `excluded[]` with `pegged_not_named` |

- **No shock size is set by a template.** Every size parameter is
  request-only (no default, no range) until #113 publishes values. Bounds are
  structural (0–1 for fractions).
- **Assumptions by class.** `mechanics` covers what is shocked and the
  recorded edges, each with its `source_ref` and `evidence_locator`.
  `behaviour` covers stated sizes, with source `request`.
- **Recovery.** `recovery` is `"none assumed"` unless the request states a
  fraction. A stated fraction scales the change: `sign × value × f × (1 − r)`.
- **Ranges.** Change is monotone in `f` and `r`. `low` and `high` take `f` at
  its bounds and `r` at the opposite bounds.
- **Closed and disputed edges are never followed** (the #517 view rule).
- An `opaque` leg is matched when a known node on its path rests on the
  shocked entity: its value is known, only its composition is not.
  `price_shock` matches on the underlying, so an opaque leg never matches it,
  as in `peg_loss`.

### Errors added

- `422 template_not_available` with `missing_edge_kind[]` (for example
  `["depends_on:bridge"]`) when no holding of the subject has a current edge
  of the required kind, whatever its target. No numbers are returned.
- `422 insufficient_inputs` with `missing: [{ evidence: "dependency_view" }]`
  when no view is supplied.

When edges of the kind exist but none reaches the named target, the run is
`not_applicable` with change `0`.

### Composite runs

`runComposite({ subject, as_of, horizon?, shocks: [2..8] })` applies an
ordered list of the four templates above and `peg_loss@1` (the depeg leg) to
one subject.

- A leg is affected once, by the first shock in order that touches it. Later
  shocks list it in `attribution[].also_touched_by` and change nothing. Order
  is part of the request and of `run_id`.
- `conservation`: `total_before = affected + unaffected`, where `affected` is
  the union of legs, each counted once. `total_exposure_after = total_before +
  value_change`. `affected_without_value_change` is the frozen or
  non-redeemable value for which no discount was stated.
- `shocks[].status` is one of `applied`, `not_applicable`,
  `template_not_available` (with `missing_edge_kind`) or
  `insufficient_inputs`. The run is `computed`, `partially_applicable` or
  `not_applicable`.

### Breach search

`breachSearch(request, inputs, { parameter, metric, comparator, limit,
tolerance, max_evaluations = 64 })` finds the smallest value of one numeric
parameter, within its published bounds, at which `metric comparator limit`
holds (`lt`, `lte`, `gt` or `gte`). It works on the new templates and on the
three #231 templates.

- **Method.** Deterministic bisection on exact decimals. It evaluates both
  bounds first: a breach at the lower bound returns that bound, and no breach
  at the upper bound returns `not_breached_within_bounds`.
- **Evaluation bound.** At most `2 + ⌈log2((max − min) / tolerance)⌉`
  evaluations (`evaluationBound()`). A tolerance that needs more than
  `max_evaluations` is refused with `tolerance_too_fine`.
- **Refusals.** `search_refused` with `parameter_not_monotone` when the
  template does not declare the parameter monotone for that metric
  (`monotone_metrics` on the new templates, `BREACH_MONOTONE` for the #231
  ones), and with `metric_not_available` when the metric has no value.
- **Output.** The result is a property of the scenario under its stated
  assumptions, not a likelihood. It carries the disclaimer, the bracket
  `{ not_breached, breached }`, `evaluations` and `evaluation_bound`.
- **Search bounds.** Every finished search, including a found breach, carries
  `bounds: [min, max]`, the parameter range it searched (added 2026-12-16).
