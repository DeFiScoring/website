# R7-766: #766 restricted cash allocation, validation record

- Revision: branch `claude/gallant-clarke-365o9k-risk` on main `cabd152a`. Synthetic fixtures only; no RPC, no live data, no production access.
- Module: `worker/lib/risk/cash-allocator.js`. Contract: `docs/data-contracts/risk-cash-allocator.md`.
- Command: `node test/risk-cash-allocator.mjs`

## Observed (expected = each named case)

```
PASS  payroll 80k on day 1 is covered
PASS  …using the 50k payroll-only cash first
PASS  debt 60k on day 3 is short 30k
PASS  the day-4 receipt does not cover a day-3 bill
PASS  a permitted receipt before the day-3 cutoff closes the gap only in its scenario
PASS  lexicographic coverage equals exhaustive enumeration (case 1)
PASS  …and with the early-receipt scenario
PASS  no source is spent twice
PASS  changing priority moves the shortfall: debt-first covers debt, payroll short 30k
PASS  …which also matches exhaustive enumeration
PASS  20k cash + 60k facility against 100k → shortfall 20k (claims repay the facility; never counted twice)
PASS  the claims are excluded as pledged_to_facility
PASS  delaying claim B beyond the deadline → shortfall 30k
PASS  unknown facility capacity → gap range 0–80k
PASS  observed zero capacity → gap 80k
PASS  provider complete at h9, bank credit at h16 → zero settled bank cash at h12
PASS  …and 10k at h16
PASS  a receipt with only provider completion is never settled
PASS  so a h12 bill is not covered by it
PASS  the same cutoff written in two time zones gives the same result
PASS  17:00 New York before DST (2026-03-07) = 22:00Z
PASS  17:00 New York after DST (2026-03-09) = 21:00Z
PASS  a 21:30Z credit misses a 17:00 New York cutoff after DST
PASS  fees reduce the usable receipt: 1,000 less 15 leaves a 15 gap
PASS  an explicitly ineligible recipient is excluded with a reason, and its cash goes to the next bill
PASS  the decision record is immutable
PASS  false coverage and unresolved are counted separately
PASS  late settlement is its own count; a predicted shortfall that was short is correct

28/28 passed
```

## Notes
- Case 2 is read as follows: the two claims secure the nonrenewable facility and repay it, so they are not spendable twice. With the facility's base limited to claims due by the deadline, the stated figures follow: 20k, 30k, 0–80k and 80k.
- Outcome measurement at maturity needs real outcomes and is shown here on synthetic actuals only.
