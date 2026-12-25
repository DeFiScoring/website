## Unreleased — A lending read that fails is never "no debt" (#1670, #124)

- A failed or cut-short Aave, Spark, Compound or Morpho read used to count as "no position", so a borrower could score as a wallet with nothing borrowed. It is now a failed input: the score is `partial`, `inputs_failed` names the read, and the score is not stored.
- A Morpho debt whose price cannot be read is reported as a debt. When only some of a wallet's Morpho markets could be read, the scan says so instead of showing the health factor of the rest.
- Compound collateral that could not be read or priced no longer lowers the health factor. The health factor is withheld, unless Compound itself says the account can be liquidated. A partly read list of collateral assets is no longer kept for a week.
- `/api/defi`: `healthSummary.band` is `unknown`, not `no-debt`, when a lending read failed or a debt has no health factor. New field `healthSummary.complete`.
- The Morpho market lookup is asked once more, a second later, when the provider refuses it.
- Expect more `partial` scores, and fewer stored ones, while the Morpho market lookup is unreliable. No score band, weight or threshold changed.
