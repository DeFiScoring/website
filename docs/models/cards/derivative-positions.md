# Model card: derivative_position · derivative-position-risk@0.1.0-draft

Owner: Session 05 lane (models, evidence and validation), issue #191. Consumers owned elsewhere are listed below.
- The relationship edges this model reads are owned by the registry track (#110).
- Canonical-versus-wrapped supply divergence is owned by #111.
- Portfolio look-through and the stress lab are owned by #116.
- Ranking is owned by Session 04.
- The public evidence view (#222) is owned by Session 06.
- Outcome validation (#118) is owned by Session 10.

## Coverage
This card covers positions whose risk is the risk of something they claim on, plus what stands in between. There are four position types.

| Type | What it covers |
|---|---|
| `receipt` | Lending receipts, vault shares and savings wrappers. |
| `lst` | Liquid-staking tokens and wrappers of them. |
| `lp` | Two-leg liquidity positions valued from observed pool state. |
| `bridged` | Bridged or wrapped representations of an asset on another chain. |

The registry class label is `derivative_position` and the registry version is `derivative-position-risk@0.1.0-draft`. The subject type is `asset`; whether LP positions become a subject type of their own is not decided yet.

This version is a draft. No threshold is set, so the version abstains with `class_model_not_ready` until the thresholds are measured and the [readiness review](/methodology/#readiness-review) has passed.

A ticker is never resolved to a subject, so a list that names underlyings by ticker is not an input.

## Question and quantity
How severe is the evidence that a holder of this position is exposed to loss? The exposure can come through what the position ultimately claims, or through the wrapper, counterparty, leverage, validator set, discount or bridge in between, over the horizon.

The quantity is `risk_severity`, from 0 to 100.

## Direction, horizon and bands
- **Direction:** `higher_is_more_risk`.
- **Horizon:** `P90D`.
- **Bands:** the shared reference bands: severe ≥ 80, high ≥ 60, elevated ≥ 40, moderate ≥ 20 and low ≥ 0.
- **Aggregation:** worst-of over the six dimensions.

Cut-offs and hysteresis have no effective date until they are measured.

## Dimensions and features
**Look-through.** A position resolves to its underlying subjects through recorded relationships of four kinds: `wraps`, `bridged_from`, `receipt_of` and `underlying_of`.
- For the first three kinds, `from_id` is the derivative, `to_id` is the underlying, and the ratio is the number of underlying units per derivative unit.
- `underlying_of` is read in reverse, with the inverse ratio.
- These directions are an assumption, which the registry has not confirmed yet. The registry has no `stakes` or `pools` kinds: an LST uses `receipt_of`, and an LP uses observed pool state.

Each edge must meet these conditions:
- It is valid at the as-of time.
- It is not disputed. A disputed edge gives `sources_in_conflict`.
- It carries an exact ratio. A missing ratio is never read as 1.
- It has a source and an observation time no older than the maximum edge age. An older edge gives `input_stale`.

Units are multiplied as exact rationals, so a weight such as 1.15 stays exactly 1.15. LP legs use the same calculation as the wallet score. They carry `valuation` (method, source and as-of of the pool state). A pool state without a source and date lowers confidence (`lp_pool_state_unsourced`). One observed after the evaluation time is not used (`pool_state_after_evaluation_time`).

**Traversal bounds.** Traversal has a published maximum depth and a maximum number of edge visits.
- A cycle gives `unresolved_loop`, listing the cycle's edges.
- A chain deeper than the maximum, or an exhausted step budget, gives `unresolved_depth`, listing the path.
- Several paths to one underlying (a diamond) are summed. They are not a loop.

**The six dimensions:**
- **underlying:** the worst severity and the worst dimension state over every underlying reached with non-zero weight, from one snapshot. The snapshot id is carried. A position is never rated better than its weakest underlying. A `conflicting` or `stale` underlying dimension passes on as it is.
- **counterparty:** the redemption path (instant, a queue of known length, or none) and an EOA-held upgrade of the wrapper. A queue of unknown length is `insufficient`.
- **leverage:** stated leverage, or the geometric sum of a recursive loop at a loan-to-value below 1. Unknown leverage is `insufficient`, never 1×. The figure carries its `basis`: numerator, denominator and method.
- **slashing:** the largest operator share of the validator set against a limit, plus slashing history not covered by insurance. It lists the `staking_edges` it applies to.
- **depeg:** the maximum discount and the longest run above the threshold, both exact on the observation grid. A single observation is not a series. A series older than its maximum age is `stale`.
- **bridge:** the security model (native, light client, optimistic or multisig), a multisig threshold below the minimum, and a reviewed incident list. A multisig bridge with no stated threshold is `insufficient` (`multisig_threshold_unknown`); an unknown threshold never counts as enough signers. With no incident in the lookback window, the output is the dated statement "No bridge incident recorded as of <date>." The result names the `bridge_id` and the `bridge_edges`; a bridge that is not identified is `null`.

**Applicability matrix.** "yes" means required; "n/a" means `not_applicable`.

| Type | counterparty | leverage | slashing | depeg | bridge |
|---|---|---|---|---|---|
| `receipt` | yes | yes | n/a | yes | n/a |
| `lst` | yes | n/a | yes | yes | n/a |
| `lp` | yes | n/a | n/a | n/a | n/a |
| `bridged` | yes | n/a | n/a | yes | yes |

**Exposure attribution.** The model spreads each holding over its underlyings exactly. One observation key counts once: a token read both as a raw balance and as a classified position is reported as de-duplicated. An unresolvable holding is reported, not dropped or guessed.

**Cohort supply.** The model treats a representation's supply as a claim on its *immediate* underlying. The claim is never added to the canonical supply, and never counted again one layer down: wstETH is a claim on stETH, which is itself a claim on ETH. Claims above the underlying's own supply are reported as a divergence.

- **Incomplete records:** a bridge incident without a date or source, an operator without a readable stake, or a discount point without a value makes the factor `insufficient`; it is never dropped. If nobody stated whether a single key can upgrade the wrapper, confidence is one step lower and the note `upgrade_control_unstated` is shown.

## Required and optional inputs
**Required:** the `underlying` dimension and every factor the matrix marks "yes". These outcomes withhold the overall rating:

| Input condition | Result |
|---|---|
| Unknown or unsourced factor data | `required_dimension_insufficient` |
| Stale factor data | `input_stale` |
| Conflicting factor data | `sources_in_conflict` |
| An underlying absent from the snapshot | `unresolved_underlying`, listing the missing subjects |
| A withheld underlying | `underlying_withheld`, carrying that underlying's reason code (abstention is inherited) |

**Optional:** none in this version.

## Intended use
Tracing what a position actually exposes its holder to:
- the issuer, bridge, validator set and wrapper in between;
- comparing a liquid-staking or savings token with its underlying;
- attributing a portfolio's or cohort's exposure once.

Weights carry their path of edges and the snapshot of the underlying ratings. Confidence and abstention reasons are shown alongside.

## Uses it must not be put to
- Not a probability of loss, of a depeg or of a bridge failure.
- Not a price view and not advice to hold, buy, sell or redeem.
- Not a statement that a wrapper is redeemable at par.
- Not a valuation. Exposure is in units of the underlying, not in a currency.
- Not to be read without its confidence, its abstention reasons and the as-of of its underlying snapshot.

## Exclusions
- `instrument_outside_model`: perpetuals, options and off-chain derivatives.
- `underlying_by_ticker`: the underlying is given as a ticker string rather than a registry subject id.
- `wrapper_unverified`: the wrapper, receipt or bridge contract is not verified in the registry.
- `position_type_unknown`: the type is outside the applicability matrix.
- `no_lookthrough_edge`: a base asset routed here; it belongs to its own class model.

## Known limitations and failure modes
- Edge direction and the missing `stakes`/`pools` kinds are open questions of the registry. A different convention changes the reading of `wraps`, `bridged_from` and `receipt_of`, and is caught by the reverse-edge fixture.
- LP legs use floating-point pool math. They match the hand-computed legs within a relative tolerance of 1e-12. Attribution needs exact decimal leg amounts, so LP legs enter a portfolio as observed decimal strings.
- Leverage reads a stated figure or a simple geometric loop. Liquidation cascades and correlated collateral are not modelled.
- Depeg reads the discount series as given. Choosing executable quotes over last trades is the job of the data collection.
- Confidence is inherited from the underlyings and lowered for multi-hop look-through. It does not yet weigh edge age.
- Thresholds are unmeasured. Every number in the fixtures is synthetic.
- Redelivery and duplicates: an identical record delivered twice counts once. Two different records under one edge id make that edge disputed, and the position is not resolved through it. Two different supply rows for one subject leave that subject's supply unresolved; they are never summed.

## Fixture summary
The fixtures are synthetic positions, edges and ratings in `test/fixtures/class-derivative/positions.mjs`; none describes a real subject. Results come from `test/class-derivative.mjs`. `behaviour` covers the issue's own cases (loop, over-depth, bridge incident, sustained discount, validator concentration, withheld underlying, recursive loop) and is not part of the #186 tally.

| Kind | Count | Passed | Failed |
|---|---|---|---|
| positive | 6 | 6 | 0 |
| missing_required_input | 2 | 2 | 0 |
| stale_input | 2 | 2 | 0 |
| conflicting_sources | 2 | 2 | 0 |
| excluded_structure | 2 | 2 | 0 |
| mislabelled_class | 2 | 2 | 0 |
| adversarial_lookalike | 1 | 1 | 0 |
| behaviour | 7 | 7 | 0 |

The portfolio and cohort double-count fixtures equal the hand-computed exposure exactly:
- portfolio: ETH 21.05 and USDC 155;
- cohort: claims on ETH of 500 against 1000, with wstETH counted once, on stETH.

## Validation status
Not yet validated against outcomes. No calibration, coverage or accuracy is claimed until outcome validation reports measured results.

Implementation check, not validation: look-through attribution, cohort supply, loop leverage, operator concentration and the depeg feature are recomputed by an independent second implementation, written from the same definitions.

## Change history
- 0.1.0-draft (2026-12-10): first slice. Look-through, traversal bounds, exact attribution, cohort supply, applicability matrix, inherited abstention and the documents for the readiness review. No threshold set. No reviewer sign-off.
- 2026-12-18 (documentation only, version unchanged): validation status names the second implementation of the calculations.
- 2026-12-23 (0.1.0-draft, behaviour fix): leverage, slashing, bridge and LP results name what they were read from; an unsourced pool state lowers confidence and one observed after the evaluation time is not used. Thresholds stay unset; no output was published.
- 2026-12-24 (0.1.0-draft, defect fix): missing or unreadable records no longer lower a severity. Thresholds stay unset; no output was published.

## For maintainers
- Class issue #191. The readiness review is the class gate of #186, and the reference bands are `REFERENCE_BANDS` (#178). Dimension keys are defined in #177.
- Every threshold is null in `docs/models/classes/derivative/params.draft.json`.
- The subject type of LP positions, the edge direction and the missing `stakes` and `pools` kinds are questions on #110. Supply divergence is #111, collectors #182.
- LP legs come from `positionAmounts` in `univ3-math.js`, not from a copy. The yield-token list in `worker/lib/defi-protocols.js` names underlyings by ticker and is not an input. `attributeExposure` and `cohortSupply` are the functions behind the two sections of those names.
- The second implementation is `scripts/oracle/class_oracle.py`, written from `docs/models/oracles.md` and run by `test/class-oracle.mjs`. It covers look-through attribution, `cohortSupply`, `loopLeverage`, `operatorConcentration` and `depegFeature`. Its results, including any registered divergence, are in `docs/validation/models/2026-12-18-s13-class-oracles.md`.
- The rule for redelivery and duplicates is #621, reviewed by the designated owner on 2026-12-19.
- Outcome validation is #118 and baseline measurement #247. The changes of 2026-12-18 are recorded as DFS-20261218-S13.
