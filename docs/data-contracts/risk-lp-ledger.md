# Concentrated-liquidity ledger (R9, #768)

Module `worker/lib/risk/lp-ledger.js` (`lp-ledger/1`); test `test/risk-lp-ledger.mjs`.

- `accrueFees` adds `floor(liquidity × Δfee_growth_inside / 2^128)` raw units as income, once per checkpoint key.
- `removeLiquidity` moves principal and owed fees into a **receivable**. The split stays `"unknown"` when only a total is evidenced.
- `collect` reduces the receivable and never creates income (idempotent by receipt id).
- `reconcile` keeps expected minus received as an `unresolved` amount; it is never written off.
- `portfolioTotal` needs every position read at one canonical block with a complete response, and a price for every **positive** amount (a verified zero needs none). Otherwise it is blocked with reasons: `unread_position`, `mixed_block_heights`, `short_response` or `unpriced_positive_amount`.
- `versusHolding` reports LP value = principal + fees − costs against the held basket.
- `rangeStatus` keeps deployed capital apart from earning liquidity. Out of range, the inventory is shown and no fee accrual is assumed.
