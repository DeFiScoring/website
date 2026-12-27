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

`hysteresis` (points, ≥ 0) is a model parameter. A subject with a previous band moves to an adjacent band only once its severity is at least `hysteresis` points inside the new band, past the boundary it crossed; otherwise it keeps its previous band. `hysteresis = 0` is plain lookup. Hysteresis never holds the band below the band of a reviewer's floor ([overrides.md](overrides.md)).

The publication job (#179) takes the previous band from the cohort's latest published snapshot before the run's as-of, and only when the same model version rated the subject there. After a withheld day, a first publication, a promotion or a rollback, the band comes from the table alone. The item records the band it was held against (`decision_inputs.prev_band`, shown to readers as `previous_band`), so reconstruction needs no other snapshot. The severity is always published as computed. The stored evaluation keeps the band the table gives, because it depends only on the version and its features. Alerts consume this (#116).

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

Values are set after baseline measurement (#247) and published with their effective date. **While any is unset, the class is `class_model_not_ready`**: nothing is rated on invented thresholds. A threshold that is set but cannot be applied (text where a number belongs, a share above 1, an unreadable date) is refused at registration (`onboarding_value_invalid:<key>`), and a class that carries one is `class_model_not_ready`. Thresholds are part of the model version's parameter document, so changing one creates a new version (#176, #185).

## 5. Abstention reason codes

Contract version: `1`. Contract hash: `df3d40cd9f247584a0f061208519bc79728605f2159de6b04b416bb209f63a60` (SHA-256 of the contract body in `ABSTENTION_CONTRACT`: version, reason codes with their text and whether dimensions are shown, publication states, dimension states and the absent label).

The codes below, the states in §6 and the label in §7 form one versioned contract. Adding, removing, renaming or reordering any of them needs a new contract version, a new hash and an update to this table; `test/asset-bands.mjs` pins the hash, and the browser mirror carries the same version. A published item records the version it was decided under (see §8).

Stable codes, in precedence order. The first that applies is the primary reason; the rest are secondary.

| Code | Condition | Dimensions shown? |
| :--- | :--- | :--- |
| `subject_tombstoned` | Subject merged, migrated or removed | no |
| `subject_excluded` | Subject matches a class-card exclusion (#186) | no |
| `subject_model_mismatch` | Version does not declare this subject type or class | no |
| `override_withholding` | Active override withholds until its expiry has passed (#184); an expiry that cannot be read has not passed | no |
| `class_model_not_ready` | No active, gate-passed version; thresholds unset or not yet effective; parameter document invalid | yes, if assessed |
| `below_onboarding_threshold` | Fails a set onboarding threshold, or the coverage, source count or history is not a number the threshold can apply to | yes, if assessed |
| `required_dimension_insufficient` | A required dimension is missing or unusable | yes, if assessed |
| `sources_in_conflict` | A required dimension has unresolved source conflict, or is given twice | yes, if assessed |
| `input_stale` | A required input is older than `max_input_age_days`, or an assessed required dimension carries no parseable `as_of` (an undated input cannot be checked, so it is never read as fresh) or one later than the decision (it could not have been an input) | yes, if assessed |

## 6. Publication states

`rated` · `partially_assessed` (some dimensions shown, overall withheld) · `withheld` (nothing shown) · `pending_review` · `not_applicable` (e.g. a wallet subject under an asset model).

Rules:
1. An overall rating is computed only when every required dimension is `assessed`. A missing dimension is never replaced by a neutral value.
2. Aggregation is a parameter: `worst_of`, or `weighted_mean` with a declared weight for every required dimension. A required dimension without a weight refuses aggregation (`class_model_not_ready`).
   - **Non-compensating dimensions (#525).** A `weighted_mean` document must also declare `aggregation.non_compensating`: a non-empty list of weighted required dimensions. The overall severity is then `max(rounded weighted mean, severity of each declared dimension)`, so a dimension held at a minimum severity (for example by an override cap, [overrides.md](overrides.md)) cannot be averaged into a more favourable overall value. `aggregationProblems(doc)` returns `aggregation_non_compensating_undeclared` for a document without the list, `aggregation_non_compensating_unknown:<dim>` for a name that is not a weighted required dimension, and `aggregation_weight_missing:<dim>` for a required dimension without a weight. Registration calls it, so a new document without the declaration is refused.
   - **Historical documents.** A `weighted_mean` document registered before the declaration existed has no `non_compensating` key. Parameters are immutable, so `decide()` keeps its original arithmetic and its snapshots reconstruct unchanged (#179). It cannot be re-registered without the declaration; changing the rule for that model means a new version.
   - `worst_of` already never compensates and takes no declaration.
3. A stale, conflicting or insufficient dimension is shown with its state and no value.
4. Every withheld or partial result carries exactly one primary reason code from §5.
5. **Explicitly supported dimensions (#186).** A version may declare `dimensions.standalone`, a subset of its declared dimensions. While the overall rating is withheld with `class_model_not_ready` (the gate has not passed, the version is not active, or its thresholds are unset or not yet effective), only those dimensions are shown. If the thresholds are not set and in effect, they are shown with their severity but without a band label, because a band table that is not in effect is not presented as one. A version that declares an empty list shows no dimension while not ready. A version without the key shows every assessed dimension, as before. Hard reasons (§5, "no") still show nothing, and other reasons are unaffected.

## 7. The absent-score label

One label everywhere: **Not scored**. It is the label the wallet score already uses (`worker/lib/bands.js` `UNKNOWN_BAND`). `methodology.md` and the browser strings that said "Unscored" now say "Not scored". The RWA panels, the protocol scanner and the Pro score display, which said "Not rated" or "No score", now say it too, and `test/quantity.mjs` fails when a script shows another label. The legacy wallet API value `score_band: "unscored"` is unchanged (#180).

## 8. Version and history

Each newly published snapshot item names the contract version it was decided under in `abstention_contract` (inside the hashed item). Items stored before the key existed keep their bytes and hash and carry no `abstention_contract`. The reconstruction comparison is unaffected because it compares state, overall, dimensions and reasons. Registration refuses a gated parameter document whose aggregation or standalone declaration fails these rules (`aggregationProblems`).

History:
- Contract `1` (2026-12-14): first versioned form of the reason codes, states and absent label (unchanged from the draft). Added the `non_compensating` declaration for `weighted_mean` (#525) and the `standalone` dimension declaration (#186). Wallet bands unchanged.
- 2026-12-14: snapshot items record `abstention_contract`; registration checks the aggregation declarations.
