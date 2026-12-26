# Independent oracle for monitoring indicators and dependency profiles

Issues: #526 (monitoring) and #521 (bridge and oracle dependencies). Contracts: [`tiers-and-review.md`](tiers-and-review.md) and the cards [`bridge-profile.md`](cards/research/bridge-profile.md) and [`oracle-profile.md`](cards/research/oracle-profile.md). Method and limits are those of [`oracles.md`](oracles.md).

`scripts/oracle/monitoring_oracle.py` is a second implementation in Python, with exact fractions and no code from the library. `test/monitoring-oracle.mjs` runs fixed boundary cases and random ones through both and compares every result. All rows are synthetic. Agreement shows that the arithmetic matches these definitions. It does not show that an indicator predicts anything, and it sets no limit.

## Monitoring indicators

| Indicator | Definition | No value when |
| --- | --- | --- |
| `band_distribution_shift` | Half the summed gap between the shares of each band among rated subjects, this snapshot against the previous one. The previous side is the version's own class. | No previous snapshot, or a side with no rated subject |
| `band_change_share` | Subjects rated on both sides whose band differs ÷ subjects rated on both sides | No subject is rated on both sides |
| `abstention_rate:<reason>` | Items not rated for that first reason ÷ items | No items |
| `coverage` | Rated items ÷ items | No items |
| `stale_or_conflicting_input_share` | Linked features that are `stale` or `conflicting` ÷ linked features | No linked features |
| `feature_shift:<key>` | The largest gap between the two empirical distribution functions, looked up at every observed value | No window, an empty side, or a value that is not a decimal |

**Reference window.** `[from, to]`, both ends included. A row counts when its value was computed in the window, and no row computed by `to` replaces it. A correction made after `to` leaves the reference as it was.

**Limits.** `max` is breached by a value above it, `min` by a value below it. Equal is within. A limit with no source, with both sides or neither, or that is not a decimal of zero or more is not set.

## Dependency profiles

| Function | Definition |
| --- | --- |
| Backing | Escrowed below minted is `unreconciled`. The gap is exact. A missing or negative supply is `unknown`. |
| Feed age | Time since the newest update at or before the date. Older than the feed's own rule is stale; equal is not. |
| Divergence | (feed − market) ÷ market, 12 places, half to even. `unknown` without a corroborated, non-zero market price. |
| Change detection | The oracle uses the closed form of the two-sided cumulative sum: the running total less its lowest point so far, zero included. The library uses the step-by-step form. The first index above `h` is flagged. |
| Bridge exposure | Each representation once, at its newest value at or before the date. Two different values on that date are `conflicting`, and neither is used. |
