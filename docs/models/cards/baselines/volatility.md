# Baseline card: realised volatility · baseline.volatility@2

<!-- A comparison baseline (#251), not a rating model. Definition: docs/models/baselines.md. Register: validation/baselines/registry.json. Checked by test/validation-baselines.mjs. -->

## Coverage
Assets with an archived daily price series on the decision date.

Register id `baseline.volatility@2`. It runs offline only. It is not in the model registry, and no page or API serves it.

## Question and quantity
Which subjects' prices moved the most over the last 30 days? The output is an ordering with ranks. It is not one of the published quantities: it has no severity, band, confidence or score.

## Direction, horizon and bands
A higher volatility is riskier (`higher_value_is_riskier`). Rank 1 is the riskiest. Equal values share a rank. There are no bands. The horizon is the one the comparison uses for every model.

## Dimensions and features
One feature: the sample standard deviation of daily log returns over the 30 days that end at the decision time, from `price_usd`.

## Required and optional inputs
Required: a USD price at most 2 days old, and at least 80% of the window's daily returns. A return needs prices exactly one day apart from one source. Gaps are not bridged. There are no optional inputs.

## Intended use
A reference in walk-forward reports. A class model is compared with it on the same subjects, dates, outcomes and horizon.

## Uses it must not be put to
It is not a rating, and not advice on holding or listing an asset. A rank says nothing about how likely or how large a loss is. A rank must not be shown to a reader as a risk level.

## Exclusions
- A subject that is not in the archived universe on the decision date, including one that had already ended.
- Any subject whose input is missing or unusable. It is listed as an abstention with its reason, and never ranked last.
- A subject with too few returns, a price in another unit, and two sources that give different prices for the same time.

## Known limitations and failure modes
- Past volatility says little about a sudden failure. A pegged asset looks calm until it breaks.
- A thinly traded asset can look calm because its price is rarely updated.
- The window, trade size, freshness budget and thresholds are fixture parameters until baseline measurement (#251). They are not recommendations.

## Fixture summary
In the `volatility` scenario the baseline follows the planted order. In the other three it does not. An independent recomputation agrees on every ranked subject (`test/s28-validation-oracle.mjs`). All fixtures are synthetic.

## Validation status
Not yet validated against outcomes. It has run on synthetic fixtures only, and no comparison on real archived data exists. No person has reviewed it yet.

## Change history
- `@1`: first definition.
- `@2`: a return now uses two prices from one source. A price in another unit, a price stored as text, and two sources that disagree are no longer used. `@1` could take the gap between two sources for a price move.
