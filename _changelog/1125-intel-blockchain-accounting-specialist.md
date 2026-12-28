## Unreleased — Internal intelligence blockchain accounting specialist (#1125)

- Reconstructs finalized synthetic token ledgers, reconciles bridge escrow and compares netted claim exposure with an independent base census. Receipts pin admitted input evidence and the finalized cuts used for calculation.
- The deferred offline suite covers forked observations, independently reported balances, bridge residuals, double-counted exposure, offsetting issuer errors and evidence refusals.
- Inputs that repeat a JSON key or hold an unknown field are refused.
- Unknown fields are refused at every depth. A misspelt `previous_finalized` used to switch off the check that finality never goes back.
- A malformed event is refused even when it lies outside the finalized range. Before, it was skipped and the answer still said reconciled.
