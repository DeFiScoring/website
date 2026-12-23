## Unreleased — Lending pilot: an independent check of the position, and stricter inputs (#1386, #790, #791, #795)

Synthetic fixtures only. No live position is reconstructed and no route or source changes.

- #790/#791: `positionLegs()` takes a replayed account to its exact LTV and health factor at one block. `scripts/oracle/lending_position_oracle.py`, which shares no code with the modules, rebuilds the same positions from the same events. The suite compares both on 254 manifests, including one unit below, at and above the threshold.
- #790: a zero or negative price, a log delivered twice, a read tied to no event and a block with no hash now withhold the reserve. Collateral with a zero threshold no longer lowers the LTV. A replay says how many balances were compared with a direct read.
- #791: a threshold shock of 0 is treated as a shock. Out-of-range shocks and unknown price statuses are refused. Dust debt no longer divides by zero. These were recorded as DIV-004, DIV-006 and DIV-007 (#1114); their cases are now regression tests.
- #795: accruing to an earlier time, a withheld market and inconsistent vault shares are refused.
- #790: a start or cutoff block on another branch now withholds everything; it still gave a health factor. Reserves in an eMode category, a falling index, a liquidation that does not say how it was paid and two rule changes with no order are withheld. A liquidator paid in the asset no longer gets aTokens. The age of each index and price is reported, and refused past a limit the manifest sets.
- #790: the independent program reads the same two rules (liquidation payout, order of rule changes) from the event, and the random sample covers them.
- #795: a refused action leaves the market unchanged. A market with a protocol fee is withheld.
