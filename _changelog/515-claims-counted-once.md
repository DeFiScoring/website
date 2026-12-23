## Unreleased — Redemption, reuse and liquidation figures count each claim once (#515, #522, #762)

- A redemption run no longer counts a claim that is already waiting as a new claim. Before, total claims could exceed the supply.
- Collateral reused by several loans is refused when together they reuse more than was borrowed.
- The liquidation report no longer calls a repayment eligible when the collateral cannot cover it, and counts a repeated request once.
