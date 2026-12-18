# R12-771: #771 synthetic leverage bounds, validation record

- Revision: branch `claude/gallant-clarke-365o9k-risk` on main `cabd152a`. Synthetic fixtures only; no RPC, no venue, no production access.
- Module: `worker/lib/risk/synthetic-leverage.js`. Contract: `docs/data-contracts/risk-synthetic-leverage.md`.
- Command: `node test/risk-synthetic-leverage.mjs`

## Observed

```
PASS  equity 12,000, IM 5,000, 10% retention of 100,000 → transferable at most 2,000
PASS  a balance shown in spot and margin enters once
PASS  a 3,000 bill stays at least 1,000 short
PASS  retention 0.5% → 0.8% with 700 remaining moves buffer +200 → −100 at fixed price
PASS  no execution is inferred
PASS  a contingent rebate stays unavailable until a reconciled receipt
PASS  …and counts once reconciled
PASS  matched long/short: net directional 0, underlying counted once (20,000)
PASS  adverse funding 0.1%/day × 5 days on 20,000 = 100, margin 500 → 400, 100 unavailable
PASS  a custodian release delayed past settlement is a missed settlement with 0 available
PASS  no default forecast is produced
PASS  PT loop traces to underlying 170, discount 5%, debt 70
PASS  a repeated edge stops recursion with an explicit unresolved amount
PASS  after expiry with conversion evidence: value at face 170, net 100
PASS  after expiry without conversion evidence: value unresolved
PASS  admission requirements are documented

16/16 passed
```

## Remaining exclusions
- Live adapters (slot reads, venue statements, custodian terms) are not connected; they depend on open upstream ingestion issues. Fixture arithmetic supports no frequency estimate or admission.
