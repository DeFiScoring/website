# R9-768: #768 LP receivables after close, validation record

- Revision: branch `claude/gallant-clarke-365o9k-risk` on main `cabd152a`. Synthetic fixtures only; no RPC, no venue, no production access.
- Module: `worker/lib/risk/lp-ledger.js`. Contract: `docs/data-contracts/risk-lp-ledger.md`.
- Command: `node test/risk-lp-ledger.mjs`

## Observed

```
PASS  1,024 × 2^119 / 2^128 adds 2 raw units
PASS  …once (same checkpoint replayed)
PASS  100 expected vs 99 received keeps one unresolved unit
PASS  removing liquidity: 100 principal + 7 fees → 107 receivable
PASS  collecting 60 leaves 47 and creates no new income
PASS  a replayed collection is a no-op
PASS  insufficient evidence keeps the split unknown
PASS  verified zero X and 360 Y at price one → 360
PASS  positive unpriced X blocks completeness
PASS  a short position response blocks
PASS  mixed block heights block
PASS  an unread second position blocks
PASS  opening 240 Y, holding 390 Y, LP 330 + 20 − 5 = 345 → 45 Y short of holding
PASS  out-of-range inventory stays visible without assumed fee accrual

14/14 passed
```

## Remaining exclusions
- Live adapters (slot reads, venue statements, custodian terms) are not connected; they depend on open upstream ingestion issues. Fixture arithmetic supports no frequency estimate or admission.
