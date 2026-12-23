## Unreleased — Return-series features record what they excluded and why (#512)

Nothing in production calls this yet: the quality limits are still unset, so
every series is reported as insufficient.

- New `seriesFeature` in `worker/lib/return-series.js` builds the stored
  feature record for realized volatility and maximum drawdown. It carries the
  used, excluded and gap counts, the reasons, and every check that was not made.
- `recordFeature` accepts inputs of a predecessor subject joined by a registry
  edge, when the caller names it. Each link keeps its own subject.
- `recordFeature` binds its inputs as one parameter. A feature with more than
  about 100 inputs would have failed on D1.
