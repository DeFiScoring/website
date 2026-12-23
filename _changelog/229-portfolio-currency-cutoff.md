## Unreleased — Portfolio analysis: truthful currency labels and relationship cutoff (#229, #230)

- Amounts are labelled with the currency of the prices. A portfolio kept in EUR no longer shows its USD total as EUR.
- A total in the portfolio's own currency is given only from a dated, sourced rate; otherwise it is empty, with the reason.
- A wrapper, reserve or bridge link recorded after the analysis date is not used. That share is shown as not looked through. Stored look-through runs follow the same rule.
- The analysis contract is now 1.2.0. No public route serves it yet.
