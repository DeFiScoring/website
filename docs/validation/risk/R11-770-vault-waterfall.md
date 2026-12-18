# R11-770: #770 vault authority and waterfall, validation record

- Revision: branch `claude/gallant-clarke-365o9k-risk` on main `cabd152a`. Synthetic fixtures only; no RPC, no venue, no production access.
- Module: `worker/lib/risk/vault-waterfall.js`. Contract: `docs/data-contracts/risk-vault-waterfall.md`.
- Command: `node test/risk-vault-waterfall.mjs`

## Observed

```
PASS  100 assets, 30 allocated, cap 60 → current exposure 30
PASS  a further ≤30 is a reachable scenario, never a booked holding
PASS  a disabled allocator changes the reachable amount to 0
PASS  a revoked curator role also removes the reachable amount
PASS  junior-first, junior 20 / senior 80: losses 15, 20, 35 → senior 0, 0, 15
PASS  conservation incl. residual capital at loss 15
PASS  conservation incl. residual capital at loss 20
PASS  conservation incl. residual capital at loss 35
PASS  conservation incl. residual capital at loss 100
PASS  conservation incl. residual capital at loss 120
PASS  a loss above capital leaves an unabsorbed amount
PASS  missing order of priority withholds tranche recovery, preserving observed holdings
PASS  a share named SENIOR is not evidence of seniority
PASS  redemption before recognition pays 50 and moves the loss to remaining holders (price 0.8)
PASS  after recognition pays 45, remaining price 0.9
PASS  a queue cap of 20 pays 20 and queues 30 shares
PASS  synchronous fixture: conversion 100, fee-adjusted preview 98, withdrawal cap 40 — distinct
PASS  each is tied to a version and a source manifest

18/18 passed
```

## Remaining exclusions
- Live adapters (slot reads, venue statements, custodian terms) are not connected; they depend on open upstream ingestion issues. Fixture arithmetic supports no frequency estimate or admission.
