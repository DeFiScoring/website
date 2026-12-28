# Subject alert rules v1 (#227)

`worker/lib/alert-rules-v1.js`, pure. Tests: `node test/alert-rules-v1.mjs`.
Client: `assets/js/threshold-rule.js` (`/research/alerts/rule/`), which calls
`GET /api/v1/alerts/metrics?subject_type=`, `GET/POST /api/v1/alerts/rules`,
`PUT/DELETE /api/v1/alerts/rules/{id}`, `POST /api/v1/alerts/rules/dry-run`.
Routes: `worker/handlers/account-risk-v1.js`, mounted in `handleV1` and answering only when
`ACCOUNT_RISK_API_ENABLED` is `"true"` (off until migration 0060 is applied). Contract:
`docs/data-contracts/account-risk-v1.md`.

## Catalogue: only metrics that can produce events

`metricCatalogue(subject_type, availability)` → `{ subject_type, version, metrics[], unavailable[] }`.
`availability` comes from the real sources through `availabilityFrom({ gateRows, publishedSnapshots, portfolioSeries })`:

| Metric | Subject types | Source | Offered when |
|---|---|---|---|
| `rating.value` (/100, above) | asset, asset_watchlist | published item `overall.severity` | some class gate is `ready` (class-gate.js) and a snapshot is published |
| `dimension.<k>` for each `COMMON_DIMENSIONS` key (/100, above) | asset, asset_watchlist | `dimensions[key=k].severity` when `assessed` | as above |
| `coverage` (%, below) | asset, asset_watchlist | `coverage.value × 100`, a decimal shift of the source string with no rounding (2026-12-16: 0.7999996 is 79.99996, below 80) | a snapshot is published |
| `portfolio.unpriced_share`, `portfolio.top_concentration` (%, above) | portfolio | stored look-through runs ([portfolio-risk-v1.md](portfolio-risk-v1.md)) | a dated portfolio series is recorded, and the scan reads it (not yet: #1476) |

Today no class has a gate-passed model (`class_model_not_ready`), so for assets
and watchlists **only `coverage` is offered**; the severity metrics are listed
in `unavailable` with that reason and its text. Portfolio offers nothing yet
(`portfolio_series_not_recorded`). A watchlist metric takes the worst member;
some members in a gap make the observation `partial` (usable), all in a gap
make it `insufficient`. If the member that was past the limit is the one in a
gap, the others do not clear the rule (alert-state.md, `beyond` and `missing`).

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
`snapshots`, `changes` (how often the value moved, not how often the rule
fired), `from`/`to`, and the final state. No history →
`available: false, reason: no_history`, no events.

## Legacy wallet rules

`/api/alerts/rules` and its kinds are unchanged. `legacyRuleView(row)` shows a
0007 `alert_rules` row in the v1 list shape with `legacy: true`, `subject_type:
wallet` and a read-only reason. `metric_label` is the stored kind, not a label:
`/research/alerts/rule/` puts it in words (`walletRow` in
`assets/js/threshold-rule.js`), links to `/dashboard/alerts/` and offers no
Pause or Delete, because `update` and `remove` do not know these ids. The view
has no state, so the page does not show one either.

## Service (`alertRulesService(deps)`) and repository

CRUD over an injected repository: `MemoryRuleRepo` for fixtures, and `D1RuleRepo`
(`worker/lib/alert-rules-store-d1.js`, table `subject_alert_rules`, migration 0060)
in the Worker. `test/account-risk-v1.mjs` runs one scenario through both and
compares the answers. `update` is one conditional UPDATE on (id, user_id, version). Each method takes the
session user and the tier limit the handler resolved (`alerts.rules`, S12).

| Method | Answer |
|---|---|
| `metrics(user, subject_type)` | the catalogue above; `400 invalid_subject_type` |
| `list(user, limit)` | `{ rules (v1, then legacy read-only), channels, quota {key, used, limit} }`; quota counts v1 and legacy rules |
| `create(user, limit, body)` | `201 { rule, warnings }`; `402 quota_reached`; validation errors as above |
| `update(user, id, body, ifMatch)` | `If-Match` version → `409 stale_version {current_version}`; subject fixed; a changed metric/comparator/level re-arms (`rearmed: true`); pause does not |
| `remove(user, id)` | `204`; another user's rule is `404` (same as missing) |
| `dryRun(user, body)` | the dry run above over `deps.history(subject_type, subject_id)` |

A rule with no confirmed channel is saved with `warnings: ["no_verified_channel"]`;
a channel the user does not own is refused (`unknown_channel`), and so is a
watchlist the user does not own (`subject_id: unknown_subject`, the answer a
missing list gets).

## Notification content

`notificationContent(rule, event, item, previousItem?)` carries the event,
value and unit, the item's `as_of`, `snapshot_id`, `model_version` and
permalink (`url`), and `coincides_with_model_change` (attribution kind
`model_change`, or a model version different from the previous item) with the
cause and previous version.
