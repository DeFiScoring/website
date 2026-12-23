## Unreleased — Exit capacity counts shared depth once, and redemption runs refuse bad inputs (#522, #515)

- Two positions in the same asset each counted the full market depth, so splitting a holding raised the value shown as exitable. They now share it, and a pooled time to exit is given per asset.
- A stablecoin redemption run with an unknown, misspelt or out-of-range parameter is refused and names the parameter. Before, it ran and could report no shortfall.
- Conflicting reported reserve totals are shown as conflicting, whatever order they arrive in.
- Research modules only. No route or page uses them.
