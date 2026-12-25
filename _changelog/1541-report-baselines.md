## Unreleased — Walk-forward reports show their baselines, empty cells and archive start (#1541, #251, #248, #249, #245)

- A model's validation report now carries the liquidity, volatility and market-cap baselines side by side, with intervals. A report without them says so and cannot be cited.
- Every class and market regime is listed, including the empty ones.
- A report cannot cover a period before the first archived record.
- A value carried over from an earlier day is marked stale unless the reader stated how old it may be.
- Outcome definitions are pinned by hash, and every rate states its data range.
- Offline tooling and synthetic data only. No published number changes.
- The comparison suite runs in less than half the time: an archive view is built once per decision time instead of once per asset.
