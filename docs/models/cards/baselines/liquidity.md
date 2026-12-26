# Baseline card: market liquidity · baseline.liquidity@2

<!-- A comparison baseline (#251), not a rating model. Definition: docs/models/baselines.md. Register: validation/baselines/registry.json. Checked by test/validation-baselines.mjs. -->

## Coverage
Assets with an archived depth record on the decision date.

Register id `baseline.liquidity@2`. It runs offline only. It is not in the model registry, and no page or API serves it.

## Question and quantity
Which subjects can absorb the least trading before the price moves 2%? The output is an ordering with ranks. It is not one of the published quantities: it has no severity, band, confidence or score.

## Direction, horizon and bands
A lower depth is riskier (`lower_value_is_riskier`). Rank 1 is the riskiest. Equal values share a rank. There are no bands. The horizon is the one the comparison uses for every model.

## Dimensions and features
One feature: executable depth within 2% of the mid price, in USD (`depth_usd_2pct`). The latest value at or before the decision time is used.

## Required and optional inputs
Required: one depth value in USD, at most 2 days old, whose value the licence lets us store. There are no optional inputs.

## Intended use
A reference in walk-forward reports. A class model is compared with it on the same subjects, dates, outcomes and horizon.

## Uses it must not be put to
It is not a rating, and not advice on holding or listing an asset. A rank says nothing about how likely or how large a loss is. A rank must not be shown to a reader as a risk level.

## Exclusions
- A subject that is not in the archived universe on the decision date, including one that had already ended.
- Any subject whose input is missing or unusable. It is listed as an abstention with its reason, and never ranked last.
- A negative depth, a value that is not a number, a value in another unit, and two sources that give different depths for the same time.

## Known limitations and failure modes
- Depth on one venue or at one moment can differ from what a seller would meet.
- The archive does not say how the depth was measured. The baseline trusts the dataset name.
- The window, trade size, freshness budget and thresholds are fixture parameters until baseline measurement (#251). They are not recommendations.

## Fixture summary
In the `liquidity` scenario the baseline follows the planted order. In the other three it does not. All fixtures are synthetic.

## Validation status
Not yet validated against outcomes. It has run on synthetic fixtures only, and no comparison on real archived data exists. No person has reviewed it yet.

## Change history
- `@1`: first definition.
- `@2`: a negative depth, a depth in another unit, and two sources that disagree now make the baseline abstain. `@1` ranked a negative depth as the riskiest and used one of two disagreeing sources without saying so.
