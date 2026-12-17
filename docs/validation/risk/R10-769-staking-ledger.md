# R10-769: #769 pending staking withdrawals, validation record

- Revision: branch `claude/gallant-clarke-365o9k-risk` on main `cabd152a`. Synthetic fixtures only; no RPC, no venue, no production access.
- Module: `worker/lib/risk/staking-ledger.js`. Contract: `docs/data-contracts/risk-staking-ledger.md`.
- Command: `node test/risk-staking-ledger.mjs`

## Observed

```
PASS  100 underlying backing 80 shares at 1.25 is one exposure of 100
PASS  a withdrawal receipt replacing the shares adds no capital
PASS  a transferred receipt updates the holder without changing total claims
PASS  pass-through model: a 10-unit penalty before finalization → recovery 90
PASS  …matches the independent replay
PASS  documented earlier cutoff applies the alternative rule → recovery 100
PASS  …matches the independent replay
PASS  missing cutoff → unresolved exposure
PASS  an unreviewed policy is unresolved
PASS  consensus and service penalties are reported separately
PASS  a quoted sale discount and a delayed redemption are separate alternatives
PASS  counting a sale and a redemption together is refused
PASS  choosing one route returns only that one
PASS  restaking: allocation to two operators reuses the same 100, flagged, not new capital
PASS  an unsupported-case list is published

15/15 passed
```

## Remaining exclusions
- Live adapters (slot reads, venue statements, custodian terms) are not connected; they depend on open upstream ingestion issues. Fixture arithmetic supports no frequency estimate or admission.
