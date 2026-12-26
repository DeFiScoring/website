# Baseline card: circulating market cap · baseline.market_cap@2

<!-- A comparison baseline (#251), not a rating model. Definition: docs/models/baselines.md. Register: validation/baselines/registry.json. Checked by test/validation-baselines.mjs. -->

## Coverage
Assets with an archived circulating market cap on the decision date.

Register id `baseline.market_cap@2`. It runs offline only. It is not in the model registry, and no page or API serves it.

## Question and quantity
Which subjects are the smallest? The output is an ordering with ranks. It is not one of the published quantities: it has no severity, band, confidence or score.

## Direction, horizon and bands
A lower cap is riskier (`lower_value_is_riskier`). Rank 1 is the riskiest. Equal values share a rank. There are no bands. The horizon is the one the comparison uses for every model.

## Dimensions and features
One feature: circulating market cap in USD, as the exact decimal that the market cap calculation (#163) stored. Values are ordered as decimals, never as floating-point numbers.

## Required and optional inputs
Required: one computed cap in USD, at most 2 days old. A cap of zero that was observed counts. There are no optional inputs.

## Intended use
A reference in walk-forward reports. A class model is compared with it on the same subjects, dates, outcomes and horizon.

## Uses it must not be put to
It is not a rating, and not advice on holding or listing an asset. A rank says nothing about how likely or how large a loss is. A rank must not be shown to a reader as a risk level.

## Exclusions
- A subject that is not in the archived universe on the decision date, including one that had already ended.
- Any subject whose input is missing or unusable. It is listed as an abstention with its reason, and never ranked last.
- Any cap result that was not computed (for example `missing-fx`), a par value used in place of a cap, a value in another unit, and two sources that give different caps for the same time.
- NFT collections. They have no circulating supply, so a report must use the collection's own measure and name it.

## Known limitations and failure modes
- Size is not safety. The baseline exists to show whether a rating adds anything beyond size.
- A wrong supply figure gives a wrong rank.
- The window, trade size, freshness budget and thresholds are fixture parameters until baseline measurement (#251). They are not recommendations.

## Fixture summary
In the `size` scenario the baseline follows the planted order. In the other three it does not. Subjects without supply abstain. All fixtures are synthetic.

## Validation status
Not yet validated against outcomes. It has run on synthetic fixtures only, and no comparison on real archived data exists. No person has reviewed it yet.

## Change history
- `@1`: first definition.
- `@2`: a cap in another unit and two sources that disagree now make the baseline abstain. `@1` used one of the two sources without saying so. Reason `non_numeric` was already given, and is now listed.
