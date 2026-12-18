# R8-767: #767 net return and hold benchmark, validation record

- Revision: branch `claude/gallant-clarke-365o9k-risk` on main `cabd152a`. Synthetic fixtures only; no RPC, no live data, no production access.
- Module: `worker/lib/risk/performance-ledger.js`. Contract: `docs/data-contracts/risk-performance-ledger.md`.
- Command: `node test/risk-performance-ledger.mjs`

## Observed (expected = each named case)

```
PASS  100, +20%, add 900, −10% ends at 918
PASS  strategy +8% cumulative (time-weighted)
PASS  investor −82
PASS  money-weighted is reported when uniquely defined (one sign change), and is negative
PASS  …and is a root of the flows to 1e-6
PASS  money-weighted is withheld when not unique (two sign changes)
PASS  a matched internal transfer leaves value unchanged after explicit costs
PASS  …and does not change the time-weighted return
PASS  cumulative reward 100 → 135 with 80 claimed earns 35
PASS  collecting 55 extinguishes the receivable without new income
PASS  gross 100 on 1,000 less 12 trading and 8 management → 8% net
PASS  10 wrapper units, 1.20 → 1.212 underlying, price 2,000 → 1,900 closes at 23,028
PASS  reconciles to the equivalent direct position (12.12 underlying)
PASS  share growth +240 and price drag −1,212 are exposed
PASS  same-basket hold benchmark: 12 underlying at 1,900 = 22,800
PASS  benchmark with a missing price is withheld
PASS  1,000 + 100 capital + 50 income − 8 costs closes at 1,142
PASS  immutable source, charges, benchmark and policy versions are attached
PASS  closing_mismatch blocks the comparison
PASS  missing_flow_mark blocks the comparison
PASS  unresolved_ownership blocks the comparison
PASS  zero_starting_capital blocks the comparison
PASS  missing_fx blocks the comparison
PASS  versions_missing blocks the comparison
PASS  with an FX rate the EUR line converts exactly (10 × 1.1 = 11)
PASS  zero starting capital also withholds time-weighted return
PASS  a missing mark withholds time-weighted return
PASS  a quoted APY never becomes realized performance

28/28 passed
```

## Notes
- The money-weighted result for the 100/900/918 path is reported as a per-period rate, since only one sign change makes it unique. A path with two sign changes is withheld.
