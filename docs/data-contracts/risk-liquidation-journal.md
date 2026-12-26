# Liquidation journal (`liquidation-journal/1`, #762)

`worker/lib/risk/liquidation-journal.js`, pure and fixture-only. Tests: `node test/risk-liquidation-journal.mjs`.
A threshold crossing is not an execution; this kernel keeps the steps apart.

- **Arithmetic:** exact rationals (`Q`, BigInt). Values are written `"n/d"` and displayed with `toFixed(scale)`. Nothing is rounded inside the journal.
- **Rule (pinned):** `{ version, close_factor, liquidation_threshold, bonus, treasury_share_of_bonus }`. HF = collateral × price × LT / debt.
- **Eligibility:** needs HF < 1 (exact) and 0 < repay ≤ close_factor × debt, with seized collateral ≤ collateral. A missing rule version gives `eligible: null`.
- **Seizure:** seized = repay(1+bonus)/price. Treasury gets bonus units × treasury share, and the liquidator gets seized − treasury. The journal entries conserve collateral.
- **`applyLiquidation(journal, {id, repay}, {sale?})`:** returns a new journal and never mutates its input. A repeated event id returns `duplicate`, so nothing is debited twice. An infeasible sale returns `not_executed` with the journal unchanged.
- **Toy venue:** `swapExactIn` is a constant-product pool. `evaluateSale` applies the positive-profit policy (proceeds − repay − gas > 0). A rejected sale leaves the pool unchanged; missing depth gives `feasible: null`. The pool is not an admitted deployment.
- **`report(journal, {requested, depth_available})`:** gives independent figures: `eligible_repay`, `feasible`, `executed_repay`, `unsettled_repay`, `live_debt`, `recognized_deficit` = max(0, debt − collateral value), `verified_coverage`, `health_factor`, and `input_hash`. `eligible_repay` is the largest repayment `eligibility` accepts now, so it falls below close factor × debt when the collateral cannot cover the seizure. `unsettled_repay` counts each requested id once, and only if it is eligible now. A missing version or depth withholds the dependent figure (`{value: null, withheld}`).

## Residual additions (S15, 2026-12-16)

`evaluateSale` returns `amount`, `repay`, `gas` and `swap_fee` (amount × fee, in collateral units). `applyLiquidation(j, e, { sale })` journals an executed sale with entries for the collateral sold, proceeds, repayment, gas and the venue fee, plus a `settlements` record where proceeds = repay + gas + liquidator profit. A sale whose amount differs from the collateral the liquidator was paid, or whose repayment differs from the event's, gets outcome `unreconciled` and leaves the journal unchanged. `report` adds `sale_proceeds`, `fees_paid` (debt units), `swap_fees` (collateral units), `liquidator_profit` and `settlements_reconcile`.

## Refused inputs (2026-12-25)

- `openJournal` refuses terms no market can have, by name: a close factor or liquidation threshold outside 0 to 1, a negative bonus, a treasury share outside 0 to 1, or a negative position. Before, a close factor above 1 could take the debt below zero.
- An applied event id with another amount gives `conflicting_event`. Before, it read as a harmless `duplicate`. An event without an id is refused.
- `report` lists an id requested with two amounts in `unsettled_repay.conflicting_ids` and counts neither. Before, the last one listed counted.
- Requests that together exceed `eligible_repay` compete for the same debt and collateral. `unsettled_repay` is then withheld (`competing_requests`), with `requested` and the bounds `at_least` (the largest single request) and `at_most` (never more than the debt, or than the collateral can cover). Before, three requests of 50 against a debt of 100 were reported as 150.
- A pool with a reserve of zero or less, or a fee outside 0 to 1, is refused. So are a negative sale amount, repayment, proceeds or venue fee. Before, a negative reserve or fee could make a sale look profitable.
- A negative gas cost is refused. At a price of zero an event is `ineligible` with `price_zero`.
