## Unreleased — Tail-risk, stress-propagation and return-series research: corrected and checked separately (#520, #511, #512)

- Expected Shortfall is exact when losses tie. It was too low for a price that often does not move.
- Tail figures need daily prices from one source. A backtest scores only losses over the figure's own horizon.
- Stress propagation reports the first step a subject is reached, and stresses each link's own amount when it sizes a forced exit.
- Two prices with the same time and different values no longer depend on the order they are listed in: the point is excluded.
- Two new Python references with frozen cases. Offline research code; no published figure, page or API changes.
