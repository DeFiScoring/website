# Model card: protocol_token · protocol-token-risk@0.1.0-draft

Owner: Session 05 lane (models, evidence and validation), issue #188. Curated facts (incidents, treasury disclosures) come from risk research. Consumers owned elsewhere: ranking (Session 04), the public evidence view (#222, Session 06), schedules and collectors (#182, with Session 07's sink), outcome validation (#118, Session 10).

## Coverage
Fungible governance or utility tokens issued by a protocol, with registry class label `protocol_token`. Registry version `protocol-token-risk@0.1.0-draft`. It is a draft: no threshold is set, so the version abstains with `class_model_not_ready` until the thresholds are measured and the [readiness review](/methodology/#readiness-review) has passed. Token and protocol are different subjects with different ids. The Protocol Safety Score (`GET /api/score/{slug}`) is not an input.

## Question and quantity
How severe is the evidence that a holder's position in this token may be diluted, changed by its controllers, left without treasury support, impaired by an incident, or not saleable at size, over the horizon? Quantity: `risk_severity`, 0 to 100.

## Direction, horizon and bands
`higher_is_more_risk`. Horizon `P180D`. Bands are the shared reference bands (severe ≥ 80, high ≥ 60, elevated ≥ 40, moderate ≥ 20, low ≥ 0), aggregated worst-of over the five factor groups. Cut-offs and hysteresis have no effective date until measured.

## Dimensions and features
Each factor group is one dimension, mapped to the common dimension keys. Factor states: `assessed`, `observed_none`, `insufficient`, `stale`, `conflicting`.
- **supply_unlocks** (class-specific: dilution). Measures the share of circulating supply that unlocks within the horizon, and mint authority (none, capped, uncapped). Circulating supply is read from at least two sources; if they disagree beyond the limit, the factor is `conflicting`. "No unlocks scheduled, verified" together with "no mint authority" is `observed_none`. A schedule item is a dated tranche or a linear stream (start, end, amount); a stream crossing the evaluation cutoff is split pro rata at it. Supply unlocked after the latest circulating observation but by the cutoff is reported as `unlocked_since_supply_observation_share` and counts toward severity with the share ahead (`unlock_share_in_horizon`, horizon end inclusive). An item without a usable date is `unlock_schedule_malformed`, never dropped. A schedule, mint record or supply observation dated after the cutoff is not read (`unlock_schedule_after_cutoff`).
- **governance_controls** (common key `governance`). Reads the recorded control facts: an EOA-held upgrade facet, the minimum change delay against the timelock minimum, and verified-immutable contracts (`observed_none`). Every control fact shown carries its source and as-of. A governance receipt (for example an executed vote that moves treasury funds) is control evidence only; it never stands in for a treasury disclosure.
- **treasury** (class-specific: issuer resilience). Measures the share of the treasury held in the token itself. An undisclosed treasury is `insufficient`, never zero, whatever governance receipts exist; the treasury disclosure is not control evidence either.
- **exploit_history** (common key `operational_dependencies`). A reviewed, dated incident list within the lookback window, with remediation status. With no incident in the window, the output is the dated statement "No incident recorded as of <date>." It is never "safe". A review older than its maximum age is `stale`. Only an incident marked `confirmed` counts as a confirmed incident: an unlabelled item still raises severity (conservatively) but is published as unconfirmed (`unconfirmed_incidents`) and lowers confidence (`incident_unconfirmed`). No loss amount is published from an unlabelled item.
- **realizable_liquidity** (common key `liquidity`). Exit cost at the reference ladder size. A size beyond depth is maximum severity. A protocol-owned liquidity share above the limit adds its own severity. An unknown protocol-owned share lowers confidence and is named as `protocol_owned_share_unknown`. It is never read as zero. Capitalization is shown and never read for severity.

- **Incomplete records:** these make the factor `insufficient` instead of reading as the favourable case: an incident without a date or source, a missing incident list, a "scheduled" unlock with no schedule, an unknown change delay or list of single-key controls, a treasury share outside 0 to 1, and a reference step without a cost.

## Required and optional inputs
All five factor groups are required. Unknown unlock, control, treasury or incident data is `insufficient` and withholds the overall rating (`required_dimension_insufficient`); it is never a neutral or favourable default. Stale inputs withhold with `input_stale`. A supply conflict withholds with `sources_in_conflict`. Optional inputs: none in this version.

## Intended use
Comparing the dated, sourced evidence behind protocol tokens: dilution ahead, who can change the contracts and how fast, treasury dependence on its own token, incident record, and the cost to exit at size. Confidence and abstention reasons are shown alongside.

## Uses it must not be put to
- Not a probability of loss or of an exploit.
- Not a price view and not advice to hold, buy, sell or list a token.
- Not a rating of the protocol itself: protocol and token are separate subjects.
- "No incident recorded" is not a statement that the protocol is free of risk.

## Exclusions
- `identity_not_verified`: contract identity not verified in the registry, including ticker lookalikes (`subject_excluded`).
- `routed_to_derivative_model`: wrapped or bridged representations, which go to the derivative position model (`subject_model_mismatch`).
- `routed_to_stablecoin_model`: stablecoins, which go to the stablecoin model (`subject_model_mismatch`).
- `design_outside_model`: rebasing or reflexive designs (`subject_excluded`).
- `issuer_protocol_unresolved`: no resolvable issuer protocol (`subject_excluded`).
- `subject_ids_not_distinct`: token and protocol share an id (`subject_excluded`).
- `supply_unverifiable`: supply cannot be verified (`subject_excluded`).

## Known limitations and failure modes
- Unlock schedules come from published vesting documents. An undisclosed or changed schedule is invisible until reviewed.
- Control facets read through proxies can miss delegate paths.
- Treasury composition is a point-in-time share. It does not model how a treasury would be sold.
- Incident records depend on the review cadence.
- Exit cost reflects only the venues we read. Coverage is stated, and fewer venues lowers confidence.
- Severity mappings are fixture values until baseline measurement.
- When two supply readings share the latest date, the smaller circulating figure is used, so the unlock share is the more conservative of the two.

## Fixture summary
Synthetic dossiers in `test/fixtures/class-protocol-token/dossiers.mjs`; none describes a real token, protocol or incident. Results from `test/class-protocol-token.mjs`:

| Kind | Count | Passed | Failed |
|---|---|---|---|
| positive | 8 | 8 | 0 |
| missing_required_input | 3 | 3 | 0 |
| stale_input | 2 | 2 | 0 |
| conflicting_sources | 1 | 1 | 0 |
| excluded_structure | 2 | 2 | 0 |
| mislabelled_class | 1 | 1 | 0 |
| adversarial_lookalike | 1 | 1 | 0 |

## Validation status
Not yet validated against outcomes. No calibration, coverage or accuracy is claimed until outcome validation reports measured results.

Implementation check, not validation: the supply that unlocks between two dates is recomputed by an independent second implementation, written from the same definitions.

## Change history
- 0.1.0-draft (2026-12-10): first draft. No threshold set, readiness review not passed, no reviewer sign-off.
- 2026-12-18 (documentation only, version unchanged): validation status names the second implementation of the calculations.
- 2026-12-24 (0.1.0-draft, defect fix): missing or unreadable records no longer lower a severity. Thresholds stay unset; no output was published.

## For maintainers
- Class issue #188. The readiness review is the class gate of #186, and the reference bands are `REFERENCE_BANDS` (#178). Dimension keys are defined in #177.
- Every threshold is null in `docs/models/classes/protocol-token/params.draft.json`.
- Control facts come from the registry (#110) through `governanceFacets`, exit cost from `liquidityAtLadder`. Supply conflicts are routed to #111. The Protocol Safety Score is frozen by #180.
- The second implementation is `scripts/oracle/class_oracle.py`, written from `docs/models/oracles.md` and run by `test/class-oracle.mjs`. It covers `unlockedBetween`. Its results, including any registered divergence, are in `docs/validation/models/2026-12-18-s13-class-oracles.md`.
- The smaller-supply rule for two readings of one date is #621, reviewed by the designated owner on 2026-12-19. Delegate paths: see `control_facets` in #177.
- Derivative positions are covered by #191, stablecoins by #189.
- Outcome validation is #118 and baseline measurement #247. The changes of 2026-12-18 are recorded as DFS-20261218-S13.
