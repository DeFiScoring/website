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

## Repeated reads and unknown ticks (2026-12-26)

- `portfolioTotal` also blocks with `repeated_read` (the amount would be added twice) and `unlisted_position`.
- `rangeStatus` returns `in_range: null` and `earning: null` without a whole-number tick and range. No fee accrual is assumed.
- The pool's fee counter wraps at 2^256. The caller passes the growth difference modulo 2^256, so a negative one is refused, as are negative amounts and prices.

Independent reference: `scripts/oracle/ledger_oracle.py`, frozen in `test/fixtures/risk-ledger-oracle.json`. Its cases are artificial and are no evidence about a real product.
