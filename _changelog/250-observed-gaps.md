## Unreleased — Risk bands no longer flip at a cut-off, and model checks catch NaN and undated values (#250)

- The outage checks now cover an input that says it was observed but whose value is null, absent, NaN or infinite. A model must treat it as a gap with a reason.
- The stale-data check now expects a value with no date, an unreadable date or a future date to be excluded, not treated as fresh.
- Publishing now applies the rule in methodology section 6: near a cut-off, an asset keeps its band until its value has moved the stated number of points past it. The job never passed the previous band before, so the rule had no effect.
- A published item says which band it was held against (`previous_band`). The severity itself is never adjusted.
- No asset rating is published yet, so no published value changes. Wallet and protocol scores are not affected.
