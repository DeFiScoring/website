# Asset-risk bands, onboarding thresholds and abstention

Status: specification, draft for review by risk research, worker/API and product (#178). Machine form: [`worker/lib/asset-bands.js`](../../worker/lib/asset-bands.js), browser mirror [`assets/js/asset-bands.js`](../../assets/js/asset-bands.js). Tests: [`test/asset-bands.mjs`](../../test/asset-bands.mjs). Public summary: `methodology.md` §6.

Wallet bands (720 / 660 / 580) are unchanged and are not covered here.

## 1. Direction and scale

Asset risk is the `risk_severity` quantity from the [quantity contract](../data-contracts/quantities.md): an integer severity index on 0–100 where **higher means more risk**. Every value carries `direction: "higher_is_more_risk"` and a `horizon` (ISO-8601 duration or `point_in_time`). Bands are ordinal descriptions. They are **not** probabilities and are not calibrated to outcomes (#118, #249).

## 2. Band table

Band keys and labels are fixed. Boundaries are a parameter of each model version.

| Key | Label | Reference floor (provisional) |
| :--- | :--- | :--- |
| `severe` | Severe risk | 80 |
| `high` | High risk | 60 |
| `elevated` | Elevated risk | 40 |
| `moderate` | Moderate risk | 20 |
| `low` | Low risk | 0 |

- Floors are listed highest first, strictly descending, and the bottom floor equals the scale minimum. Ceilings are derived from the next floor and never typed.
- The reference table has `effective_from: null`. It is not in effect for any published rating; class cut-offs are set in class model cards (#113) after baseline measurement.
- The Worker and browser copies agree on every integer 0–100 (parity test).

## 3. Hysteresis

`hysteresis` (points, ≥ 0) is a model parameter. A subject with a previous band moves to an adjacent band only once its severity is at least `hysteresis` points inside the new band, past the boundary it crossed; otherwise it keeps its previous band. `hysteresis = 0` is plain lookup. Alerts consume this (#116).

## 4. Onboarding thresholds

Admission of a subject to the rated universe. This is not advice on whether anyone should hold or list an asset.

| Parameter | Meaning | Value |
| :--- | :--- | :--- |
| `min_required_assessed` | Required dimensions that must be assessed | not set |
| `min_coverage` | Minimum coverage (0–1) | not set |
| `min_sources` | Minimum independent sources | not set |
| `max_input_age_days` | Maximum age of any required input | not set |
| `min_history_days` | Minimum observation history | not set |
| `effective_from` | Date the thresholds take effect | not set |

Values are set after baseline measurement (#247) and published with their effective date. **While any is unset, the class is `class_model_not_ready`**: nothing is rated on invented thresholds. Thresholds are part of the model version's parameter document, so changing one creates a new version (#176, #185).

## 5. Abstention reason codes

Stable codes, in precedence order. The first that applies is the primary reason; the rest are secondary.

| Code | Condition | Dimensions shown? |
| :--- | :--- | :--- |
| `subject_tombstoned` | Subject merged, migrated or removed | no |
| `subject_excluded` | Subject matches a class-card exclusion (#186) | no |
| `subject_model_mismatch` | Version does not declare this subject type or class | no |
| `override_withholding` | Active, unexpired override withholds (#184) | no |
| `class_model_not_ready` | No active, gate-passed version; thresholds unset or not yet effective; parameter document invalid | yes, if assessed |
| `below_onboarding_threshold` | Fails a set onboarding threshold | yes, if assessed |
| `required_dimension_insufficient` | A required dimension is missing or unusable | yes, if assessed |
| `sources_in_conflict` | A required dimension has unresolved source conflict | yes, if assessed |
| `input_stale` | A required input is older than `max_input_age_days` | yes, if assessed |

## 6. Publication states

`rated` · `partially_assessed` (some dimensions shown, overall withheld) · `withheld` (nothing shown) · `pending_review` · `not_applicable` (e.g. a wallet subject under an asset model).

Rules:
1. An overall rating is computed only when every required dimension is `assessed`. A missing dimension is never replaced by a neutral value.
2. Aggregation is a parameter: `worst_of`, or `weighted_mean` with a declared weight for every required dimension. A required dimension without a weight refuses aggregation (`class_model_not_ready`).
3. A stale, conflicting or insufficient dimension is shown with its state and no value.
4. Every withheld or partial result carries exactly one primary reason code from §5.

## 7. The absent-score label

One label everywhere: **Not scored**. It is the label the wallet score already uses (`worker/lib/bands.js` `UNKNOWN_BAND`). `methodology.md` and the browser strings that said "Unscored" now say "Not scored". The legacy wallet API value `score_band: "unscored"` is unchanged (#180).
