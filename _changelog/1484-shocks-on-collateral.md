## Unreleased — Price shocks act on the whole collateral of a loan (#1484, #231, #519)

- A price fall or a lost peg used to be applied to a loan's net value. A position with 1,000 of collateral and 900 of debt showed a loss of 20 in a 20% fall. It now shows 200.
- The run states that debt was held constant, and can end below zero.
- Runs without debt are unchanged.
