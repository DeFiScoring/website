# Alert metric catalogue (#227) — contract v1.0.0

`worker/lib/alert-metrics.js` is the server side of subject-typed threshold
rules: the metric catalogue the rule routes publish and validate against, the
evaluator over the #221 state machine (`worker/lib/alert-state.js`),
notification content, and the dry run.

**Status: fixture-only.** Pure functions; no D1, KV, fetch or clock. The routes
(`GET /api/v1/alerts/metrics`, `GET/POST /api/v1/alerts/rules`,
`PUT/DELETE /api/v1/alerts/rules/{id}`, `POST /api/v1/alerts/rules/dry-run`) and
the `alert_rules` rebuild are session 03's (#200). Evaluation on snapshot
publish and in the scan loop is session 07's (#293). Test: `test/alert-metrics.mjs`.

## Catalogue

`catalogue({ subject_type, live_sources, subject? })` returns only metrics whose
`source` is in `live_sources`. A metric without a live source is **absent**,
never listed as disabled. The handler decides which sources are live from what
is wired; on main today only `wallet_scan` is.

| Metric id | Subjects | Unit | Direction | Comparators | Source |
|---|---|---|---|---|---|
| `health_factor`, `liquidation_risk`, `price`, `score_change`, `approval_change` | wallet | ratio / USD / points / — | as today | as today | `wallet_scan` (legacy kinds, evaluated by `alerts.js` / `alert-state.js` unchanged) |
| `rating.value` | asset, asset_watchlist | /100 | higher is more risk | above | `asset_rating` |
| `rating.band` | asset, asset_watchlist | band (low=0 … severe=4) | higher | above | `asset_rating` |
| `dimension.<key>` for each #177 common dimension | asset, asset_watchlist | /100 | higher | above | `asset_dimensions` |
| `confidence` | asset, asset_watchlist | level (low=0, medium=1, high=2) | lower is more risk | below | `asset_rating` |
| `coverage` | asset, asset_watchlist | % | lower | below | `asset_rating` |
| `peg.deviation` | asset (stablecoin class only) | bps | higher | above | `peg` |
| `cap_rank.change` | asset | places | either | changes_by (no clear level) | `cap_rank` |
| `portfolio.issuer_share_max` | portfolio | % | higher | above | `portfolio_analysis` (`concentration.issuer`) |
| `portfolio.bridge_share_max` | portfolio | % | higher | above | `portfolio_analysis` (`concentration.bridge`) |
| `portfolio.opaque_share` | portfolio | % | higher | above | `portfolio_analysis` (`totals.opaque / totals.valued`) |
| `portfolio.unvalued_positions_share` | portfolio | % | higher | above | `portfolio_analysis` (unpriced + unknown + unavailable over `inputs.position_count`) |
| `portfolio.scenario_loss` | portfolio | % | higher | above | `scenario_run` (needs `params.scenario_id`; reads the run's `value_change` result) |

`protocol_event` is not in the catalogue: nothing feeds it (#709 removed it from
the form; it returns when the S07 scan loop does, #293).

The portfolio metrics name the look-through outputs they read: a concentration
dimension `by` (`issuer`, `bridge`) and its `rows[].share_of_valued`, with the
`opaque`, `unknown` and `not_bridged` rows never counted as an issuer or
bridge. The look-through has no separate `metric_id`; the concentration `by`
and the scenario result `metric` (`value_change`) are the ties.

Each entry carries `id` (also as `key`, the field the setup client reads),
`label`, `unit`, `direction`, `comparators`, `min`, `max`, `default_trigger`,
`default_clear`, `labels` for ordinal metrics, `classes`, `needs`, `source`,
`description` and `data_status`.

The setup client's fixture (`test/fixtures/threshold-rules/build.cjs`) uses a
demo model's dimension key (`dimension.market_liquidity`); the server uses the
#177 keys. The client offers whatever the server returns.

## Validation: `validateRule(input, { live_sources, canAccess, subject? })`

- Unknown subject type or missing id → `400 invalid_request`.
- A metric not in the live catalogue for that subject type (unknown, no live
  source, another subject type, wrong class, `protocol_event`) →
  `400 unsupported_metric`.
- `canAccess(subject_type, subject_id)` false → `403 subject_not_accessible`.
- Level metrics: trigger and clear required, inside `min…max`; for `above` the
  clear level must be at or below the trigger, for `below` at or above it.
- Change metrics: trigger required; a clear level is refused.
- `dwell`: 0–10 snapshots. `notify_coverage_loss` defaults to true.
- Wallet rules validate as `engine: "legacy"` and keep today's semantics.

## Data status

The observation's status is the #119 word of its source value. A rated
rating is `observed`; `partially_assessed` is `partial` when it has a value and
`insufficient` when it does not; `withheld`, `pending_review` and
`not_applicable` are `insufficient` with the withheld reason. Dimension rows use
their own status. Anything not `observed`, `observed_zero` or `partial` is a
**gap**: it never raises or clears a breach and leaves the last observation
untouched. Rules here are snapshot-driven (each tick is a publication, not a
poll), so coverage grace defaults to 0: the first withheld snapshot emits
`coverage_lost`, and the next usable one emits `coverage_restored`.

## Evaluation and notifications

`evaluateMetricRule(rule, memory, snapshot)` reads one observation and steps
the #221 state machine (threshold with hysteresis and dwell, or the delta kind
for `cap_rank.change`). A watchlist rule (`evaluateWatchlistRule`) is evaluated
per member asset, each with its own memory. Events keep the #221 deterministic
id and add: `subject`, `metric` (with unit), `value` and `value_text`,
`threshold`, `as_of`, `snapshot_id`, `model_version`, `previous_model_version`,
`model_version_changed`, `permalink` (`/research/rating/?id=…&snapshot=…` for
asset items) and a plain-language `text`. When the model version differs from
the previous usable observation's, the text says the change coincides with a
model version change.

## Dry run

`dryRun(rule, history)` replays the rule over past snapshots, oldest first,
and returns `{ replay: true, label: "Replay of past data, not a prediction",
available, from, to, snapshots, usable_snapshots, changes, events[] }`. With
fewer than two usable snapshots it returns `available: false` with
`reason: "insufficient_history"`. It never extrapolates.
