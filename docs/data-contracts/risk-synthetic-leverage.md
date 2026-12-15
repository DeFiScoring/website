# Synthetic margin, PT leverage and custodian settlement (R12, #771)

Module `worker/lib/risk/synthetic-leverage.js` (`synthetic-leverage/1`); test `test/risk-synthetic-leverage.mjs`. Research-only fixtures: no venue connection, no trading.

- `transferCeiling` = equity − max(initial margin, retention × notional), with venue, margin mode and rules version pinned. Shared spot and margin balances are counted once, by balance id.
- `retentionBuffer` shows the buffer at fixed price under the effective retention and infers no execution. Contingent rebates count only after a reconciled receipt.
- `stressMatched` covers adverse funding on a matched long/short and a custodian release delayed past settlement. It reports unavailable margin and missed settlement, counts the underlying once, and makes no default forecast.
- `tracePtLoop` traces PT units, maturity discount and debt. A repeated edge stops recursion with an `unresolved` amount. After expiry the value is at face only with conversion evidence; otherwise it is unresolved.
- `ADMISSION_REQUIREMENTS` lists what any later admission needs.
