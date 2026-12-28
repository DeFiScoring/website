# Model card: stablecoin (Fiat-backed) · stablecoin-risk@0.1.0-draft

Owner: Session 05 lane (models, evidence and validation), issue #189. Ranking (Session 04), the public evidence view (#222), schedules and outcome validation (#118) are owned elsewhere and consume this card's outputs.

## Coverage
Assets with registry class label `stablecoin` in the **fiat_backed** peer group. `reserve_model: offchain_fiat`: the issuer states that off-chain fiat or cash-equivalent reserves back the token. Registry version `stablecoin-risk@0.1.0-draft` (draft: no threshold is set, so the version abstains with `class_model_not_ready` until the thresholds are measured and the [readiness review](/methodology/#readiness-review) has passed).

## Question and quantity
How severe is the evidence that this token may fail to hold its stated reference value, or fail to be redeemable for it, over the horizon? Quantity: `risk_severity`, from 0 to 100.

## Direction, horizon and bands
`higher_is_more_risk`. Horizon `P30D`. Bands are the shared reference bands (severe ≥ 80, high ≥ 60, elevated ≥ 40, moderate ≥ 20, low ≥ 0), aggregated worst-of over assessed dimensions. Cut-offs and hysteresis have no effective date until measured. A rating is comparable only within the fiat_backed peer group; no cross-group ranking is produced.

## Dimensions and features
- **peg_stress**: deviation from the registry's reference currency and value, using the cross-venue median at each timestamp over a 7-day window. Features: maximum deviation, seconds beyond tolerance, recovery time of recovered episodes, and an unrecovered episode (`depegged_in_window`, maximum severity). A point needs at least the minimum venue count. Venues further apart than the spread limit make the point `conflicting`. A price quoted in another currency than the registry reference is refused (`reference_mismatch`). The latest point older than the age limit is `stale`. Every result states the window it covers.
- **reserve_evidence**: the type and age of the latest dated **and sourced** reserve attestation or audit. An attestation without a source is not evidence. An attestation older than the confidence age lowers confidence one step; older than the abstention age makes the dimension `stale` and the overall rating is withheld (`input_stale`). The reserve dimension is dated at evaluation; the attestation date is kept as `evidence_date`. The attestation's reporting period and scope are shown; one that is not stated is listed as missing.
- **redemption**: who may redeem (anyone, verified holders, institutions only) and any suspension overlapping the window (maximum severity). Carries its source and as-of.
- **freeze_controls** (optional): whether an admin freeze capability exists and whether it was used in the window. Carries its source and as-of. When the fact is absent, unsourced, undated or dated after the evaluation time, it is shown as `insufficient` with its reason. It is never omitted, because an omitted capability would read as none.

- **Incomplete records:** an unknown freeze capability, unrecorded freeze events or a missing suspension history is `insufficient`; none of them reads as "none". So is an event or suspension without a time. A price point that cannot be read counts for no venue and lowers confidence.

## Required and optional inputs
Required: peg_stress, reserve_evidence, redemption. Optional: freeze_controls. If a required dimension is insufficient, stale or conflicting, the overall rating is withheld with that reason, while assessed dimensions can still be shown (`partially_assessed`). Optional dimensions only enrich the view.

## Intended use
Reading the dated evidence behind a stablecoin's peg, reserves or collateral, and redemption terms, compared with other tokens of the same peer group, with the confidence label and abstention reasons shown.

## Uses it must not be put to
Not a probability of depeg or loss. Not advice to hold, buy, sell or list a token. Not a statement about an issuer's legal or regulatory standing. Not comparable across peer groups or with the legacy wallet score.

## Exclusions
- `yield_bearing_wrapper`: yield-bearing or rebasing wrappers, assessed as derivative positions (`subject_excluded`).
- `identity_not_verified`: contract identity not verified in the registry, including symbol lookalikes (`subject_excluded`).
- `bridged_representation`: bridged copies on another chain (`subject_excluded`).
- `hybrid_without_rule`: hybrid designs with no published group rule (`subject_excluded`).
- `tokenized_fund_share`: tokenized fund shares, covered by the real-world asset model (`subject_model_mismatch`).
- `no_reserve_evidence`: no dated attestation or audit at all (`subject_excluded`).

## Known limitations and failure modes
Reserve evidence is only as current as the attestor's report; the model reads its date and type, not the reserve composition. A recent attestation does not show that reserves are sufficient or that redemption will be honoured. Venue coverage decides peg confidence: with fewer venues than the high-confidence count, confidence is Medium; below the minimum, peg stress is insufficient and the rating is withheld. Market data during an outage may be thin and is withheld rather than interpolated. Severity mappings are fixture values until baseline measurement.

## Fixture summary
Synthetic dossiers in `test/fixtures/class-stablecoin/dossiers.mjs`; no dossier describes a real asset. Results from `test/class-stablecoin.mjs`:

| Kind | Count | Passed | Failed |
|---|---|---|---|
| positive | 4 | 4 | 0 |
| missing_required_input | 2 | 2 | 0 |
| stale_input | 3 | 3 | 0 |
| conflicting_sources | 2 | 2 | 0 |
| excluded_structure | 2 | 2 | 0 |
| mislabelled_class | 2 | 2 | 0 |
| adversarial_lookalike | 2 | 2 | 0 |

## Validation status
Not yet validated against outcomes. No calibration, coverage or accuracy is claimed until outcome validation reports measured results.

Implementation check, not validation: the reserve evidence and peg features are recomputed by an independent second implementation, written from the same definitions.

## Change history
- 0.1.0-draft (2026-12-10): first draft; no threshold set; readiness review not passed; no reviewer sign-off.
- 2026-12-18 (documentation only, version unchanged): validation status names the second implementation of the calculations.
- 2026-12-18 (documentation only, version unchanged): `pegFeatures` added to that second implementation. Three differences were recorded: gap time credited to the wrong episode, venue spread compared in binary floats, timestamps grouped by spelling.
- 2026-12-18 (0.1.0-draft, behaviour fix): `pegFeatures` puts each coverage gap in the episode that is open once the observation before it is read, so a gap after a depeg's first observation counts toward that episode and a gap after recovery does not. The venue spread is rounded to 10 dp before the limit check, as deviation already is. Observations are grouped by instant, not by timestamp spelling. Thresholds stay unset; no output was published.
- 2026-12-23 (0.1.0-draft, additive fields): peg results state their window; reserve evidence shows period, scope and what is missing; oracle dependencies are shown with source and as-of. No severity changes. Thresholds stay unset; no output was published.
- 2026-12-24 (0.1.0-draft, defect fix): missing or unreadable records no longer lower a severity. Thresholds stay unset; no output was published.

## For maintainers
- Class issue #189. The readiness review is the class gate of #186, and the reference bands are `REFERENCE_BANDS` (#178). Dimension keys are defined in #177.
- Every threshold is null in `docs/models/classes/stablecoin/params.draft.json`.
- The second implementation is `scripts/oracle/class_oracle.py`, written from `docs/models/oracles.md` and run by `test/class-oracle.mjs`. It covers `reserveEvidence` and `pegFeatures`. Its results, including any registered divergence, are in `docs/validation/models/2026-12-18-s13-class-oracles.md`.
- Tokenized fund shares are covered by #190, yield-bearing wrappers by #191. The three differences found on 2026-12-18 are registered on #189.
- Outcome validation is #118 and baseline measurement #247. The changes of 2026-12-18 are recorded as DFS-20261218-S13.
