# Liquidation journal (`liquidation-journal/1`, #762)

`worker/lib/risk/liquidation-journal.js`, pure and fixture-only. Tests: `node test/risk-liquidation-journal.mjs`.
A threshold crossing is not an execution; this kernel keeps the steps apart.

- **Arithmetic:** exact rationals (`Q`, BigInt). Values are written `"n/d"` and displayed with `toFixed(scale)`. Nothing is rounded inside the journal.
- **Rule (pinned):** `{ version, close_factor, liquidation_threshold, bonus, treasury_share_of_bonus }`. HF = collateral × price × LT / debt.
- **Eligibility:** needs HF < 1 (exact) and 0 < repay ≤ close_factor × debt, with seized collateral ≤ collateral. A missing rule version gives `eligible: null`.
- **Seizure:** seized = repay(1+bonus)/price. Treasury gets bonus units × treasury share, and the liquidator gets seized − treasury. The journal entries conserve collateral.
- **`applyLiquidation(journal, {id, repay}, {sale?})`:** returns a new journal and never mutates its input. A repeated event id returns `duplicate`, so nothing is debited twice. An infeasible sale returns `not_executed` with the journal unchanged.
- **Toy venue:** `swapExactIn` is a constant-product pool. `evaluateSale` applies the positive-profit policy (proceeds − repay − gas > 0). A rejected sale leaves the pool unchanged; missing depth gives `feasible: null`. The pool is not an admitted deployment.
- **`report(journal, {requested, depth_available})`:** gives independent figures: `eligible_repay`, `feasible`, `executed_repay`, `unsettled_repay`, `live_debt`, `recognized_deficit` = max(0, debt − collateral value), `verified_coverage`, `health_factor`, and `input_hash`. A missing version or depth withholds the dependent figure (`{value: null, withheld}`).
