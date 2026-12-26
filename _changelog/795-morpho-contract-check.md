## Unreleased — The Morpho pilot model is checked against the Morpho contract (#795, #712)

- The model now covers protocol fees, liquidation, bad debt, collateral
  withdrawal, and amounts given in shares. It gives the same numbers as Morpho
  Blue v1.0.0 on 960 synthetic actions.
- Fixed: the model charged interest when collateral was added. The contract does
  not, so later debts differed by a few of the smallest units.
- Positions can also be rebuilt from the contract's events alone, and compared.
- Synthetic fixtures only. Nothing is enabled, and no market is admitted.
