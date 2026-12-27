# Model card: native_crypto · native-crypto-risk@0.1.0-draft

Owner: Session 05 lane (models, evidence and validation), issue #187. Consumers owned elsewhere are listed below.
- Native identifiers are owned by the registry (#110).
- The cap snapshot and cohort are owned by #111.
- Source rights are owned by #114.
- Ranking is owned by Session 04.
- The public evidence view (#222) is owned by Session 06.
- Outcome validation (#118) is owned by Session 10.

## Coverage
This card covers the native asset of a base network: the asset its consensus pays and its transactions spend. The registry class label is `native_crypto` and the registry version is `native-crypto-risk@0.1.0-draft`.

A native asset is rated on its network and its market. It is not rated on the absence of contract-level signals designed for tokens.

This version is a draft. No threshold is set, so the version abstains with `class_model_not_ready` until the thresholds are measured and the [readiness review](/methodology/#readiness-review) has passed.

## Question and quantity
How severe is the evidence that a holder of this native asset is exposed to loss through any of these:
- weak or failed settlement;
- concentrated block production or client software;
- network halts;
- a protocol-level freeze or admin capability;
- an inability to exit at size?

The question is asked over the horizon. The quantity is `risk_severity`, from 0 to 100.

## Direction, horizon and bands
- **Direction:** `higher_is_more_risk`.
- **Horizon:** `P180D`.
- **Bands:** the shared reference bands: severe ≥ 80, high ≥ 60, elevated ≥ 40, moderate ≥ 20 and low ≥ 0.
- **Aggregation:** worst-of over the five factor groups.

Cut-offs and hysteresis have no effective date until they are measured.

## Dimensions and features
Each factor group is one dimension, mapped to the common dimension keys. The factor states are:

| State | Meaning |
|---|---|
| `assessed` | Computed from the stated sources. |
| `observed_none` | Nothing recorded in the window; always dated. |
| `later_first_party` | Assessed from external data where first-party node data is planned; confidence is one step lower. |
| `insufficient` | Required data is unknown or unsourced. |
| `stale` | Data older than its maximum age. |
| `conflicting` | Sources disagree beyond the limit. |

**consensus_finality** (class-specific: settlement assurance). The factor names the network identifier and its mechanism (PoS or PoW; any other is excluded). Finality type (probabilistic or deterministic) and typical time to finality, plus deep reorganizations (at or beyond the depth limit) and finality failures within the window. Each is a dated, sourced observation. Events outside the window do not count.

**concentration** (common key `concentration`). The combined share of the top n operators, pools or validators (by stake or hash, as stated), and the largest client implementation's share against its limit.
- At least two sources are expected. If they disagree beyond the limit, the dimension is `conflicting`; a single source lowers confidence.
- The most concentrated agreeing reading is used, never the favourable one.
- Each operator measurement is published with its source, date, basis, operator count and top share, and the client measurement with its own source and date. The factor date is the oldest of these.
- First-party data is planned (`concentration`). Until it exists, external data gives `later_first_party`.

**liveness** (common key `operational_dependencies`). Halt hours, and weighted degraded hours, within the window, clipped to it. With none recorded, the output is the dated statement "No halt or degraded period recorded in the N-day window to <date>." First-party data is planned (`liveness`), so external data lowers confidence. A review older than its maximum age is `stale`.
- Halts and degraded periods are facts about the network (`network_halt`, `network_degraded`). A gap in our own observation (`observation_gaps`) is `observation_dropout`: it adds no severity, lowers confidence, and is stated in the no-halt sentence ("in the H observed hours (G hours unobserved)"). Overlapping gaps count once. Time both halted and degraded counts as halted only. A window with no observation at all is `insufficient` (`liveness_unobserved`), never "no halt recorded".

**custody** (common key `governance`). A protocol-level freeze or admin capability. "None" is recorded as observed, with a source and date, never assumed. A capability that has not been observed is `insufficient`.

**market_liquidity** (common key `liquidity`). Exit cost reported at every ladder size, each with its state; a size beyond depth is `insufficient_depth`. Severity uses the reference size, top-venue concentration and maximum drawdown. An unknown top-venue share adds no severity, so it lowers confidence one step and is named in `notes` as `venue_share_unknown`. It is never read as a spread market. Capitalization is shown and never read: a large capitalization with a thin book is severe on liquidity.

- **Incomplete records:** a reorg, finality failure, halt or observation gap with no readable date, length or kind makes its factor `insufficient`. It is never dropped, because dropping it would read as "none recorded". An operator or client share that cannot be read does the same for concentration.

## Required and optional inputs
**Required:** all five factor groups. These outcomes withhold the overall rating:

| Input condition | Result |
|---|---|
| Unknown or unsourced data | `required_dimension_insufficient` |
| Stale data | `input_stale` |
| A concentration conflict | `sources_in_conflict` |

Unknown data is never a favourable default. **Optional:** none in this version.

## Intended use
Comparing base-layer assets on dated, sourced network and market evidence, with confidence and abstention reasons shown alongside. The model lists every submitted native subject as rated, or as withheld or excluded with a reason, so none is silently omitted from a cohort.

## Uses it must not be put to
- Not a probability of a network failure or of loss.
- Not a price view and not advice to hold, buy or sell.
- Not a statement about wrapped, bridged, staked or exchange-held forms; those are derivative positions.
- Not to be read without its confidence, its abstention reasons and its as-of.

## Exclusions
- `identity_unresolved`: no registry subject or network identifier.
- `token_claiming_native`: a token contract presenting itself as a native asset.
- `routed_to_derivative_model`: wrapped, bridged or staked representations, which go to the derivative position model.
- `security_derived_from_other_network`: L2 gas tokens, handled as a dependency.
- `not_a_native_asset`: a subject whose form is not native.
- `insufficient_public_data`: networks without enough public data for the five factor groups.
- `consensus_mechanism_outside_model`: a consensus mechanism other than PoS or PoW, or none stated. It is never scored as one of them.

## Known limitations and failure modes
- Top-n share does not merge operators under common control. Entity clustering is a later source improvement.
- Liveness relies on reported incidents until first-party block-production data exists. Unreported degradation is missed, and confidence is lowered accordingly.
- Time to finality is a typical figure, not a distribution.
- Drawdown is a single window maximum. It is not a forecast.
- Thresholds are unmeasured. Every number in the fixtures is synthetic.

## Fixture summary
The fixtures are synthetic network dossiers in `test/fixtures/class-native/networks.mjs`; none describes a real network, pool, client or venue. Results come from `test/class-native.mjs`. `behaviour` covers the issue's own cases (multi-hour halt, dominant client, deep reorganization, freeze capability, large capitalization with a thin book) and is not part of the #186 tally.

| Kind | Count | Passed | Failed |
|---|---|---|---|
| positive | 3 | 3 | 0 |
| missing_required_input | 2 | 2 | 0 |
| stale_input | 1 | 1 | 0 |
| conflicting_sources | 1 | 1 | 0 |
| excluded_structure | 3 | 3 | 0 |
| mislabelled_class | 1 | 1 | 0 |
| adversarial_lookalike | 1 | 1 | 0 |
| behaviour | 5 | 5 | 0 |

## Validation status
Not yet validated against outcomes. No calibration, coverage or accuracy is claimed until outcome validation reports measured results.

Implementation check, not validation: the operator share, the outage hours and the unobserved hours are recomputed by an independent second implementation, written from the same definitions.

## Change history
- 0.1.0-draft (2026-12-10): first slice. Five factor groups, later-first-party confidence, observed custody, ladder liquidity with capitalization never read, cohort status and the documents for the readiness review. No threshold set. No reviewer sign-off.
- 2026-12-18 (documentation only, version unchanged): validation status names the second implementation of the calculations.
- 2026-12-23 (0.1.0-draft, owner decision): time both halted and degraded counts as halted only. Thresholds stay unset; no output was published.
- 2026-12-24 (0.1.0-draft, defect fix): missing or unreadable records no longer lower a severity. Thresholds stay unset; no output was published.

## For maintainers
- Class issue #187. The readiness review is the class gate of #186, and the reference bands are `REFERENCE_BANDS` (#178). Dimension keys are defined in #177.
- Every threshold is null in `docs/models/classes/native/params.draft.json`.
- `docs/decisions/first-non-evm-adapter.md` is not part of this slice. Its coverage table must be measured from a dated cap snapshot (#111), and no figure is stated until it is.
- `first_party_planned` names the factors that wait for first-party node data. Every source class can be reached by a Cloudflare-hosted job in M1; none needs an owner-operated node. `cohortStatus` builds the cohort list.
- The second implementation is `scripts/oracle/class_oracle.py`, written from `docs/models/oracles.md` and run by `test/class-oracle.mjs`. It covers `topShare`, `outageHours` and `unobservedHours`. Its results, including any registered divergence, are in `docs/validation/models/2026-12-18-s13-class-oracles.md`. On main `a0141620`, `outageHours` counts overlapping reports of one incident more than once (registered; fixed by #704).
- Wrapped, bridged and staked forms are covered by #191.
- Outcome validation is #118 and baseline measurement #247. The changes of 2026-12-18 are recorded as DFS-20261218-S13.
