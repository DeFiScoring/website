# Data contract: risk measures

Status: draft for review by risk research and product (#174). Source: [`risk-measures.json`](risk-measures.json). Test: section 11 of [`test/quantity.mjs`](../../test/quantity.mjs).

Each measure of risk, size and evidence has one definition here: its question, unit, precision, direction and horizon, what it assumes, what it leaves out, and when it is withheld. [`quantities.md`](quantities.md) defines the five published quantities and lists every legacy field. This page adds the measures that had their definition in separate documents: exit cost, exit time, expected shortfall, stress loss, event probability and calibration.

Rules for all of them:

1. **A withheld value is never a number.** It has a reason code from the list below, and no zero, average or neutral value takes its place.
2. **No conversion.** No measure is turned into another. A severity is not a probability, a size is not a severity, and coverage is not confidence.
3. **Legacy scales stay.** Nothing here changes a field, a scale or a value of an existing API.
4. **Every parameter is owned.** A level, window, size or limit comes from the model version or from the request, and is returned with the result.

The part between the markers is rendered from the JSON file. After an edit, run `node test/quantity.mjs --write`. The test calls the named functions with an input for every reason code, so a code in this list is one the code really returns.

<!-- BEGIN GENERATED: measures -->
### `risk_severity`

How bad could loss or impairment be for this subject?

- **Unit:** integer severity index 0–100 of one model version, shown as one of 5 ordinal levels. Quantity: `risk_severity`.
- **Precision:** Whole numbers. A weighted mean is rounded to the nearest whole number; worst-of needs no rounding.
- **Direction:** `higher_is_more_risk`.
- **Horizon:** Stated on every value: an ISO-8601 duration or point_in_time, from the model version.
- **Assumes:** The levels are ordinal. 80 is not twice the risk of 40, and values of two model versions are not comparable. The aggregation is part of the model version. A non-compensating dimension or a reviewer's minimum severity is never averaged away.
- **Leaves out:** Subjects that match an exclusion in the class model card. Market size, rank and coverage: none of them lowers or raises a severity.
- **Withheld when:** `subject_tombstoned`, `subject_excluded`, `subject_model_mismatch`, `override_withholding`, `class_model_not_ready`, `below_onboarding_threshold`, `required_dimension_insufficient`, `sources_in_conflict`, `input_stale`.
- **Legacy:** The Protocol Safety Score (0–100) runs the other way: higher is safer. Its value and shape stay as they are (#180) and it is never converted into a severity.
- **Published:** No. No class model has passed its gate.
- **Code:** `worker/lib/asset-bands.js#decide`. Contract: [`bands-and-abstention.md`](../models/bands-and-abstention.md), [`overrides.md`](../models/overrides.md).

### `model_confidence`

How far does the model's own evidence support its output?

- **Unit:** one of 3 ordinal levels: low, medium, high. Quantity: `model_confidence`.
- **Precision:** A level, never a percentage.
- **Direction:** `higher_is_more_supported`.
- **Horizon:** None. A value must not carry one.
- **Assumes:** It starts at high and goes down one level for each named weakness of the evidence, never below low. It is not a probability that the rating is right, and it never changes a severity.
- **Leaves out:** Coverage: complete inputs of poor quality give full coverage and low confidence.
- **Withheld when:** Withheld together with the rating it belongs to, with that rating's reason.
- **Legacy:** No legacy endpoint returns it. The wallet API's coverage is not a confidence.
- **Published:** No.
- **Code:** `worker/lib/quantity.js#QUANTITIES`. Contract: [`quantities.md`](quantities.md).

### `market_capitalization`

What is the circulating supply worth at a stated price and time?

- **Unit:** US dollars, exact decimal string. Quantity: `market_size`.
- **Precision:** Exact integer arithmetic, rounded once, half-even, to 6 decimals. The exact value is kept for ordering, and equal values get distinct ranks, broken by subject id.
- **Direction:** none.
- **Horizon:** None. A value carries as_of instead.
- **Assumes:** Supply, price and exchange rate are accepted observations with a source and a time. A currency other than the dollar needs a rate; a peg is never assumed.
- **Leaves out:** Fully diluted value, reserves, total value locked and NFT floor values are other sizes with their own names. Native, bridged and wrapped amounts of one economic asset are not added twice.
- **Withheld when:** `rejected-input`, `missing-fx`, `unit-mismatch`.
- **Legacy:** Existing v1 fields keep their names and decimal strings (#166).
- **Published:** Not as live ranks: source rights and an approved snapshot are still missing.
- **Code:** `worker/lib/cap-math.js#circulatingCapUsd`. Contract: [`capitalization.md`](capitalization.md).

### `source_coverage`

What share of the required inputs was observed?

- **Unit:** fraction from 0 to 1, with observed, required and missing. Quantity: `coverage`.
- **Precision:** Exactly 1 only when every required input was observed, exactly 0 only when none was.
- **Direction:** `higher_is_more_observed`.
- **Horizon:** None. A value must not carry one.
- **Assumes:** The list of required inputs belongs to the model version. A missing input is named; it is never filled with a neutral value.
- **Leaves out:** Optional inputs. The share of a cohort that is ranked, which is a share of subjects.
- **Withheld when:** Always statable when the required inputs are known; otherwise withheld with the rating.
- **Legacy:** The wallet API's coverage (0–1, share of pillar weight observed) keeps its meaning.
- **Published:** Wallet score only.
- **Code:** `worker/lib/quantity.js#validateQuantity`. Contract: [`quantities.md`](quantities.md).

### `creditworthiness`

Where does this wallet stand on the existing index?

- **Unit:** index points, whole number 300–850. Quantity: `wallet_creditworthiness`.
- **Precision:** Whole numbers.
- **Direction:** `higher_is_more_creditworthy`.
- **Horizon:** point_in_time only.
- **Assumes:** A descriptive index of on-chain behaviour under fixed weights. It has not been calibrated to defaults.
- **Leaves out:** It is not a consumer credit score, a default probability or a severity. Assets, protocols and portfolios have no creditworthiness.
- **Withheld when:** `no_onchain_history`, `data_unavailable`.
- **Legacy:** This is the legacy scale. Its range, bands and API shape do not change.
- **Published:** Yes.
- **Code:** `worker/lib/score.js#computeWalletScore`. Contract: [`methodology.md`](../../methodology.md).

### `exit_cost`

How much below the mid price does a sale of a stated size execute now?

- **Unit:** basis points of the mid value, at each stated order size.
- **Precision:** Double arithmetic, rounded to 6 decimals of a basis point.
- **Direction:** `higher_is_more_risk`.
- **Horizon:** Point in time: one observation of the depth.
- **Assumes:** The sale is one order at the observed depth, alone. No new liquidity arrives and nobody else sells. At each size the best single venue counts; an order is not split over venues. At least 3 increasing sizes, so that one small size cannot stand for liquidity.
- **Leaves out:** Total value locked and market capitalization: neither shows that anybody buys. Gas, taxes and transfer limits.
- **Withheld when:** `ladder_too_short`, `ladder_not_increasing`, `depth_required`, `bid_above_mid`, `cost_not_computable`, `too_few_venues`, `insufficient_depth`.
- **Legacy:** Not in any legacy endpoint.
- **Published:** No. It needs licensed depth data.
- **Code:** `worker/lib/common-dimensions.js#exitCostOrderBook`, `worker/lib/common-dimensions.js#exitCostConstantProduct`, `worker/lib/common-dimensions.js#liquidityAtLadder`. Contract: [`common-dimensions.md`](../models/common-dimensions.md).

### `exit_time`

How many periods does it take to sell a holding at a stated share of the volume?

- **Unit:** whole periods; the length of a period comes from the depth evidence.
- **Precision:** Exact decimals, rounded up to a whole period.
- **Direction:** `higher_is_more_risk`.
- **Horizon:** The answer is a duration. The depth is observed at one time and held constant.
- **Assumes:** Participation (above 0, at most 1) is an assumption of the request and is returned with the result. Holdings of one underlying share its depth and are added first.
- **Leaves out:** Debts, opaque positions and positions without a value.
- **Withheld when:** `no_depth_evidence`, `depth_not_positive`, `no_depth_at_size`.
- **Legacy:** Not in any legacy endpoint.
- **Published:** No. It needs licensed depth data.
- **Code:** `worker/lib/portfolio-measures.js#exitCapacity`, `worker/lib/portfolio-measures.js#exitLadder`. Contract: [`portfolio-risk-v1.md`](portfolio-risk-v1.md).

### `expected_shortfall`

How large was the average loss on the worst days of the window?

- **Unit:** fractional log-return loss, positive for a loss.
- **Precision:** Double arithmetic. The historical figure weights ties at the quantile, so it is exact for a price that often does not move.
- **Direction:** `higher_is_more_risk`.
- **Horizon:** 1 day. Any other horizon is withheld; a one-day figure is never scaled by the square root of time.
- **Assumes:** Daily prices from one stated source, without a gap above 3 days. The window and the levels (97.5% and 99% in the reference) are parameters of the model version. Production values wait for the baseline measurement (#176). It describes the past window. It is not a forecast.
- **Leaves out:** Pegged assets: their risk is a jump that a quiet window hides (#189). A portfolio figure: there is no validated model of how assets fall together (#522).
- **Withheld when:** `no_observations`, `source_not_chosen`, `last_price_older_than_budget`, `gap_in_series`, `series_not_daily`, `price_never_changed`, `pegged_asset_routed_to_189`, `horizon_not_supported_by_reference`, `insufficient_history`.
- **Legacy:** Not in any legacy endpoint.
- **Published:** No. Validation tooling only.
- **Code:** `scripts/validation/tail-risk.mjs#varEs`, `scripts/validation/tail-risk.mjs#tailRiskAt`. Contract: [`market-tail-risk.md`](../models/market-tail-risk.md).

### `stress_loss`

What would these positions be worth under the stated shock?

- **Unit:** US dollars, shares and ratios as exact decimal strings.
- **Precision:** Exact decimals. Shares keep 12 decimals and ratios 6. A breach is decided on exact amounts, never on the rounded ratio.
- **Direction:** Stated per figure: a larger loss is more risk, a larger health factor is less.
- **Horizon:** Stated on every run, within the limits of the template. The shock is applied at once, so the horizon is a label and does not scale the loss.
- **Assumes:** Every parameter is returned with its value, range and source. Limits marked template:provisional wait for #113. Debt is held constant while collateral falls.
- **Leaves out:** Any probability of the shock. What a template lists under not_modelled.
- **Withheld when:** `unknown_template`, `template_version_retired`, `invalid_request`, `parameter_out_of_bounds`, `insufficient_inputs`, `template_not_available`.
- **Legacy:** Not in any legacy endpoint.
- **Published:** Only as a what-if of the member's own positions, with its disclaimer.
- **Code:** `worker/lib/scenarios.js#runScenario`, `worker/lib/scenario-shocks.js#runShockScenario`. Contract: [`scenarios.md`](scenarios.md), [`scenario-assumptions.md`](scenario-assumptions.md).

### `event_probability`

In what share of comparable subjects did a defined event happen within the horizon?

- **Unit:** fraction from 0 to 1, always with its two counts.
- **Precision:** The exact ratio of two whole numbers.
- **Direction:** `higher_is_more_risk`.
- **Horizon:** Stated on every value, with the data range. The outcome definitions use P30D.
- **Assumes:** The event is defined before the data is read (#249). It is a historical frequency. Zero events is not zero risk: the 95% upper bound is about 3 / n.
- **Leaves out:** Censored, immature, undated and revised observations are never counted as quiet. No severity, band, wallet index or model confidence may be read as a probability.
- **Withheld when:** `insufficient_events`.
- **Legacy:** Not in any legacy endpoint.
- **Published:** No. The event thresholds and the minimum number of events are not set.
- **Code:** `scripts/validation/outcomes.mjs#calibrationCell`, `scripts/validation/rare-event.mjs#zeroEventStatement`. Contract: [`outcomes.md`](../models/outcomes.md).

### `calibration`

Among cases given a probability p, how often did the event happen?

- **Unit:** per bin: the count, the mean stated probability and the observed frequency.
- **Precision:** Double arithmetic. The bins are fixed before the outcomes are read.
- **Direction:** none: the distance between the two is the finding.
- **Horizon:** That of the probabilities it checks.
- **Assumes:** Episodes are independent; events of one cause form one episode. The bins (2 to 100, of equal width) are registered with the study.
- **Leaves out:** Cases on which the model abstained are counted apart, never dropped.
- **Withheld when:** `insufficient_independent_episodes`, `support_rule_invalid`, `immature_labels`, `post_cutoff_revisions`, `undated_labels`, `unknown_outcomes`, `event_group_missing`.
- **Legacy:** Not in any legacy endpoint.
- **Published:** No. No recorded cohort exists yet.
- **Code:** `scripts/validation/rare-event.mjs#gate`, `scripts/validation/rare-event.mjs#registeredCalibration`. Contract: [`risk-validation-harness.md`](risk-validation-harness.md).
<!-- END GENERATED: measures -->

## Not decided here

- The production window, levels and minimum history for expected shortfall (#176).
- The order sizes at which exit cost is stated for each class (#177), and the shock sizes for each class (#113).
- The event thresholds and the minimum number of events (#249).

The owner or a named reviewer sets these after a baseline measurement. Until then the code keeps them as provisional parameters or unset, and nothing that depends on them is published.
