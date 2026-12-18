## Unreleased — Evidence modules refuse plugged ledgers, sign errors and unknown provenance (#747, #750, #772, #773, #826, #828)

- Lending ledgers no longer reconcile when the gap is closed by an oversized
  rounding, a negative fee, a misspelt movement direction or a receipt used
  twice (#747).
- A health factor is withheld, not published, for negative debt or
  collateral, or for a threshold written as a percent (#750).
- A challenger ranking is not robust when scenario values are missing. A
  tie is reported as a tie (#772).
- A second observation with no known upstream source does not count as
  independent corroboration (#773).
- A position reported twice with different amounts leaves the overlap
  unresolved, whatever the order of the reports (#826).
- A NaN or negative circulating supply yields no rank. Equal
  capitalisations share a rank despite rounding noise (#828).
- A new suite, `test/evidence-oracles.mjs`, recomputes each issue's stated
  figures with its own exact arithmetic. Synthetic fixtures only.
