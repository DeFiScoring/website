# Materiality tiers, review-by dates, retirement conditions and monitoring (#526)

Version: `1` (`MODEL_MONITORING_VERSION` in `worker/lib/model-monitoring.js`).

Tests: `test/model-monitoring.mjs`. Storage: `migrations/0045_model_monitoring.sql` (slot allocated by S03 on #200; moved from the former proposal file with only its first header line rewritten).

A tier and a review are internal governance records. They say how much depends on a model and when it is next looked at. They are not a statement by any outside body, and no output may present them as one (see "Refused words").

## Tiers

The tier names are provisional until they are agreed in review. The rubric asks three questions, and every answer must be a recorded `true` or `false`. Nothing is assumed.

| Tier | Rubric | Artefacts required before promotion | Review interval |
| --- | --- | --- | --- |
| `tier_1` | Output is published, and the model is a calibrated measure (#249) or it feeds alerts. | gate artefacts (`class-gate.js` `ARTIFACTS`), walk-forward report (#248), stability tests (#250), calibration record if calibrated (#249) | to be set after baseline measurement |
| `tier_2` | Output is published as an ordinal band or list, and the model feeds no alerts. | gate artefacts, walk-forward report | to be set after baseline measurement |
| `tier_3` | Output is not published (shadow, internal or research use). | gate artefacts | to be set after baseline measurement |

## Review record (per version)

The record has these fields: `tier`, the `rubric` answers, `review_by`, `retirement_conditions` (at least one, as text), `interval`, `reference_window` and `actor_role`.

- **Interval:** either PENDING ("to be set after baseline measurement") or a measured value with its source. A value without a source is refused.
- **Reference window:** the window recorded at promotion. Feature shift is measured against it.
- **Append-only:** a new review is a new row.
- **Review states:** `current`, `due_soon`, `overdue` or `retired`. A version with no record reads `no_review_record`. `due_soon` needs a notice period. While the notice period is unset, no version is reported due soon.

## Activation rule (new versions only)

A version created after the recorded governance cutover (`model_governance_cutover`) cannot become active until it has a valid review record, and its model card has a filled-in `## Monitoring and review` section.

- **Without a recorded cutover,** every version is checked. This fails closed.
- **Legacy versions** (created before the cutover) are exempt. They get a tier and a review-by date through a reviewed, recorded back-fill script. Their values stay pending until the owner sets them.
- **Where it is enforced:**
  - `reviewGateFor(db, gateFor(db), { cutover_at })` adds the check to `model-registry.js` `transition()` on the edge out of canary.
  - Once the cutover is recorded, `transition()` refuses to make a gated version active (`change_control_required`), whatever gate it is given. `promote()` is then the only path, so every rule in it applies and every activation has a changelog entry, the first version of a class included. Raw SQL is not covered.
  - The same refusal covers a family registered with `outside_gate`. Only the registered legacy models (`LEGACY_MODELS`) may still go from draft to active, at their first registration.
  - `registerVersion()` refuses a version dated before the cutover once the cutover is recorded (`registration_backdated`). Versions older than the cutover are exempt from the review and the validation, so an earlier date would be a way around both. If the cutover is recorded ahead of time, the limit is the time it was recorded.
  - Not covered: `rollback()` restores the replaced version after checking only its class-gate artifacts. It does not ask whether that version has a validation, or whether the validation has since failed or expired. A refusal there would keep a halted model active, so the rule is left to the owner (#527).
  - `model-change.js` `promote()` calls `activationMissing` once a cutover row exists in `model_governance_cutover`. With no cutover recorded the rule is not yet in force and promotion behaves as before; the owner turns it on by recording the cutover.
- **Card template:** the template and `class-gate.js` `CARD_HEADINGS` are owned elsewhere. The new heading is requested there. Until then, this module checks the section itself.

## Monitoring indicators

Indicators are computed at each publication from stored rows only (`risk_snapshots`, `risk_snapshot_items`, `evaluation_inputs`, `features`), for one version. Values are exact fractions (numerator / denominator) with a 6-decimal string.

| Indicator | Definition | Window |
| --- | --- | --- |
| `band_distribution_shift` | Total variation distance between the rated band distributions of this snapshot and the previous one. The previous side is the same asset class, under whichever version served it; other classes in the snapshot are left out. | `previous..current` |
| `band_change_share` | Subjects rated in both snapshots whose band changed ÷ subjects rated in both. | `previous..current` |
| `abstention_rate:<reason>` | Non-rated items whose first reason is `<reason>` ÷ items. | `current` |
| `coverage` | Rated items ÷ items. | `current` |
| `stale_or_conflicting_input_share` | Features linked to the snapshot's evaluations with status `stale` or `conflicting` ÷ linked features. | `current` |
| `feature_shift:<key>` | Two-sample Kolmogorov–Smirnov statistic between the feature's values in the reference window and those linked to this snapshot. It takes no parameters. The reference is what was known when the window closed: a later correction does not change it. | `from..to|current` |

### States

| State | Meaning |
| --- | --- |
| `within_limits` ("within limits") | The value is inside a measured limit. |
| `breached` ("breached") | The value is outside a measured limit. |
| `limit_not_set` ("limit not set") | There is no limit, the limit is pending, or the limit has no source. It is reported, and never treated as passing. |
| `insufficient_history` ("insufficient history") | There is nothing to compare: no previous snapshot, no reference window, or no items. |

There is no "pass" state.

### Limits

Every limit is to be set after baseline measurement. A limit is `{ max | min, source }`, and the owner records it after measurement. A value is compared with its limit exactly, without rounding; a value equal to the limit is within it. The values in `test/model-monitoring.mjs` are fixture values only, labelled as such.

### Breach behaviour

A breach becomes a review-queue create request (S14, `worker/lib/review-queue.js` contract):

```
{ type: "model_monitoring_breach", subject_id: "model:<version_id>", cause_ref: "<indicator>@<version_id>",
  reason, due_at: null, source: "model_monitoring", links: { version_id, indicator, window, snapshot_id } }
```

- **One item per breach.** The cause is the indicator and the version, so a breach that persists over several publications stays one open item. The item names the first breached window. A rerun of the same publication creates nothing.
- **Review-by overdue** uses the existing `model_card_review_due` type, with `cause_ref` `<version_id>@<review_by>`.
- **Delivery:** requests go to an injected sink (`{ submit(request) → { created, item } }`). `reviewQueueSink(items, createItem, now)` wraps S14's own `createItem`, so the queue's dedupe applies.
- **Queue type:** `model_monitoring_breach` is in `ITEM_TYPES`. Who may act on it is the role rule passed to the queue, as for every type.
- **The step:** `monitorPublication(db, { snapshot_id, limits, sink, at })` does all of this for every model version in a published snapshot. `publishMonitored` in `model-change.js` publishes and then runs it. A monitoring failure is returned as `monitoring_error`; the snapshot stands, and the step can be run again. No scheduled job publishes asset ratings yet, so nothing calls it in production.
- **No automatic change:** a breach never changes a rating, band, snapshot or registry state. The test compares every snapshot hash and registry state before and after.

## Public model history (#252)

`governanceFor(db, version_id, state, now)` gives `tier`, `review_by`, `review_state`, `retirement_conditions` and `review_interval` for the model-history periods. A version with no record shows `governance_status: "not_recorded"`, with null values, and nothing is invented.

## Refused words

No output of this module, and no prose in this document outside the list below, uses these words. The test scans every output and this document.

<!-- refused-words -->
`certified`, `certification`, `certify`, `compliant`, `compliance`, `accredited`, `accreditation`, `regulator-approved`, `approved by regulator`, `approved by a regulator`, `audited and approved`, `guaranteed`, `guarantee`
<!-- /refused-words -->

## Open, and owned elsewhere

- **Owner:** tier names and the rubric, agreed in review; review intervals, notice period and indicator limits, set after baseline measurement; who validates (#527).
- **S14:** the `model_monitoring_breach` item type.
- **S03:** migration slot, SUITES line.
- **Owner:** record the governance cutover (one row in `model_governance_cutover`) to put the activation rule in force.
- **Class-gate and S09 owners:** the card heading in `_template.md` and `CARD_HEADINGS`, and the card text.

## Changelog

- **1** (2026-12-14): First version.
