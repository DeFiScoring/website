## Unreleased — Dated FX and settlement: no answer from conflicting or late inputs (#829)

- A credit dated after the valuation time no longer counts as settled cash.
- The newest rate is used whichever way round the pair is quoted. Conflicting, crossed or zero rates are refused with a reason, and input order never changes a result.
- Fees at or above the proceeds leave an amount unvalued instead of negative. The cost of buying a currency now includes its fees.
- A receipt or bill listed twice is counted once. A route with no holiday calendar has an unknown settlement window.
- A transfer that should have arrived, with no receipt on record, is no longer counted as money to spend, even on a guaranteed route.
- A transfer that is planned but not yet sent is no longer counted as money to spend.
- When one bill cannot be valued, every bill paid after it from the same balance says so.
- Research module and prototype only. No live page or API changes.
