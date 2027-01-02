## Unreleased — Chain records become portfolio movements, on test data (#1902, #849, 2 January 2027)

- **New module** `worker/lib/flow-movements.js`: it turns the receipt and the call trace of a transaction into the movements that the portfolio reconciliation reads. A transaction without its trace counts for nothing but its fee, and the reason is kept.
- Nothing deployed uses it. It waits for an admitted source of receipts and traces. No route, page, migration or stored value changes.
