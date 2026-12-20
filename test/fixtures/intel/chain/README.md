# Synthetic chain-accounting fixtures (INT-045, #1113)

Every token, account, block, hash, message and amount in these files is invented. None of them describes a real chain, contract, wallet, bridge or incident, and nothing here reads a live chain or touches funds. Expected values were computed by hand; the `why` fields show the arithmetic. Chain ids use the `synthetic:` namespace.

| File | Covers |
|---|---|
| `ledger.json` | Decimals 0/6/18/36 and uint256 max. mint, burn and transfer replay with the expected snapshot, plus adversarial events and tampered snapshots. |
| `pool.json` | Lending-pool balance sheet: deposit, borrow, accrual with reserve factor, repay, withdraw, bad debt absorbed by reserves first. Also rounding dust and the first-depositor share-inflation attack. |
| `finality.json` | A canonical chain with a fork. latest, safe and finalized tags; an accepted reorg above finalized; a refused reorg below it; observations stranded on the dropped branch. |
| `bridge.json` | Lock, mint, burn and release between 18 and 6 decimals: dust, pending messages, escrow reconciliation, and replayed or unbacked messages. |
| `exposure.json` | Receipt, nested-receipt, bridged and wrapped claims. Naive, look-through-netted and base-census totals; an under-backed claim; a cycle. |
