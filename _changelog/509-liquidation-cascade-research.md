## Unreleased — Liquidation cascade research prototype on fixtures (#509)

Research tooling only. Nothing is served, scheduled, stored or shown, and every
input is synthetic. Figures are scenario results for stated inputs, not
forecasts or probabilities.

- A specification and prototype extend the #509 reference case (#704) to
  several lending markets that share one collateral depth ladder and one mark.
  The liquidations' own sales move the mark, and depth refills at a stated
  rate. With both at zero and one market, it reduces to the reference case.
- Each market's result splits into a direct part (the market run alone) and an
  indirect part (through the shared depth and mark), and the parts sum exactly
  to the joint result, so nothing is counted twice.
- Ablations compare the model with the single-step baseline. Ranges over
  stated parameter bounds use the stress lab's result shape, and are withheld
  when any point in the grid abstains.
- An independent Python calculation agrees exactly with the prototype on every
  fixture and on seeded cases.
