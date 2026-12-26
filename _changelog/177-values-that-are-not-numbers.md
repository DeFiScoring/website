## Unreleased — Risk calculations withhold a figure they cannot compute (#177, #512, #513)

No published output changes: every class model stays fixture-only and the
return-series limits stay unset.

- **Concentration.** A holder whose balance is missing or negative now
  withholds the share. Before, it was skipped: without a 90% holder's balance,
  the largest holder showed as 50%. The same applies to operator and entity
  concentration.
- **Exit cost.** A bid above the mid price, or a cost outside the number range,
  withholds the venue. What counts as fully filled no longer depends on the
  token's price.
- **Volatility.** An annual period count of zero or less is refused. Before, it
  gave 0% volatility, or a value that is not a number.
- **Peg deviation.** A missing or negative price is refused, not read as zero.
- **Source agreement.** Readings of opposite sign now conflict. Before, they
  counted as agreeing.
- **Return series.** Contradictory registry edges give the same result in any
  order. A feed that repeats 1.0 as 1.00 counts as repeating. A price exactly at
  a limit is within it.
- **Class models.** No output field can hold a value that is not a number.
- **Checks.** A second implementation in Python, written from the contract,
  checks the return series (`test/market-quality-oracle.mjs`). The input sweep
  now also tries values that are not finite and the largest and smallest numbers.
