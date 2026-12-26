## Unreleased — Comparison baselines: version 2, register and cards (#1662, #251)

- **Fixed:** the liquidity, volatility and market cap baselines no longer rank an asset when two sources disagree, when a value is in another unit, or when a depth is negative.
- **Fixed:** the volatility baseline no longer takes a change of source for a price move.
- **Added:** a register of baseline versions and a card for each current baseline.
- The baselines run offline only. No served score or page changes.
