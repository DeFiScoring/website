# Subject alert rules v1 (#227)

`worker/lib/alert-rules-v1.js`, pure. Tests: `node test/alert-rules-v1.mjs`.
Client: `assets/js/threshold-rule.js` (`/research/alerts/rule/`), which calls
`GET /api/v1/alerts/metrics?subject_type=`, `GET/POST /api/v1/alerts/rules`,
`PUT/DELETE /api/v1/alerts/rules/{id}`, `POST /api/v1/alerts/rules/dry-run`.
**No route is registered yet** (shared router: S03); see the handoff.

## Catalogue: only metrics that can produce events

`metricCatalogue(subject_type, availability)` → `{ subject_type, version, metrics[], unavailable[] }`.
`availability` comes from the real sources through `availabilityFrom({ gateRows, publishedSnapshots, portfolioSeries })`:

| Metric | Subject types | Source | Offered when |
|---|---|---|---|
| `rating.value` (/100, above) | asset, asset_watchlist | published item `overall.severity` | some class gate is `ready` (class-gate.js) and a snapshot is published |
| `dimension.<k>` for each `COMMON_DIMENSIONS` key (/100, above) | asset, asset_watchlist | `dimensions[key=k].severity` when `assessed` | as above |
| `coverage` (%, below) | asset, asset_watchlist | `coverage.value × 100` | a snapshot is published |
| `portfolio.unpriced_share`, `portfolio.top_concentration` (%, above) | portfolio | portfolio-analysis | a dated portfolio series is recorded (not yet: S13) |

Today no class has a gate-passed model (`class_model_not_ready`), so for assets
and watchlists **only `coverage` is offered**; the severity metrics are listed
in `unavailable` with that reason and its text. Portfolio offers nothing yet
(`portfolio_series_not_recorded`). A watchlist metric takes the worst member;
some members in a gap make the observation `partial` (usable), all in a gap
make it `insufficient`.

## Observations (#221 words)

Rated → `observed` value. Withheld / partially assessed → `insufficient` with
the item's first reason code: a gap, never "no position". Dimension `stale`,
`insufficient`, `conflicting` → that gap word; `not_applicable` → observed
none (value null). Missing item → `unavailable`.

## Validation

`validateRule(body, { catalogue, channels })`:
- `400 unsupported_metric {reason}`: a metric not offered now (with its unavailable reason) or unknown.
- `422 invalid_rule {fields}`: `subject_id`, `comparator` (not offered for the metric), `trigger`/`clear` (`out_of_range`, `unsafe_side`), `dwell` (integers, ≤ 96 ticks / 30 days), `channels` (≤ 3, verified and owned), `status` (`active`/`paused`).
- Omitted `clear` equals the trigger (pre-#221 behaviour).

## Dry run

`dryRun(rule, history)` replays dated published states (`[{ at, state }]`)
through the #221 evaluator as kind `metric`, oldest first. The answer is
labelled `replay: true` with the text "Replay of past published data with this
rule. No alert was or will be sent from it." It lists `events` (breach, clear,
and coverage events unless `notify_coverage_loss` is false), `gaps`,
`snapshots`, `changes`, `from`/`to`, and the final state. No history →
`available: false, reason: no_history`, no events.

## Legacy wallet rules

`/api/alerts/rules` and its kinds are unchanged. `legacyRuleView(row)` shows a
0007 `alert_rules` row in the v1 list shape with `legacy: true`, `subject_type:
wallet` and a read-only reason.
