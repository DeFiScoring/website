# Concentrated-liquidity ledger (R9, #768)

Module `worker/lib/risk/lp-ledger.js` (`lp-ledger/1`); test `test/risk-lp-ledger.mjs`.

- `accrueFees` adds `floor(liquidity × Δfee_growth_inside / 2^128)` raw units as income, once per checkpoint key.
- `removeLiquidity` moves principal and owed fees into a **receivable**. The split stays `"unknown"` when only a total is evidenced.
- `collect` reduces the receivable and never creates income (idempotent by receipt id).
- `reconcile` keeps expected minus received as an `unresolved` amount; it is never written off.
- `portfolioTotal` needs every position read at one canonical block with a complete response, and a price for every **positive** amount (a verified zero needs none). Otherwise it is blocked with reasons: `unread_position`, `mixed_block_heights`, `short_response` or `unpriced_positive_amount`.
- `versusHolding` reports LP value = principal + fees − costs against the held basket.
- `rangeStatus` keeps deployed capital apart from earning liquidity. Out of range, the inventory is shown and no fee accrual is assumed.

## Residual additions (S15, 2026-12-16)

A later `removeLiquidity` adds to an open receivable and never overwrites it. The split stays known only while every part is known. `collect` refuses, changing nothing, with `{ refused: "no_receivable" }` when nothing is owed, or `collection_exceeds_receivable` when the amount is larger than what is owed. The receivable never goes negative.
