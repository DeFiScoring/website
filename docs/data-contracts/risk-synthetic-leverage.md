# Synthetic margin, PT leverage and custodian settlement (R12, #771)

Module `worker/lib/risk/synthetic-leverage.js` (`synthetic-leverage/5`); test `test/risk-synthetic-leverage.mjs`. Research-only fixtures: no venue connection, no trading.

- `transferCeiling` = max(0, equity − max(initial margin, retention × notional)), with venue, margin mode and rules version pinned. Shared spot and margin balances are counted once, by balance id. One id with two different amounts returns `state: "conflicting_balance"` with a null ceiling. Before version 2 it kept whichever row came first, so the ceiling depended on input order. `billShortfall` treats a null ceiling as no available funds.
- `retentionBuffer` shows the buffer at fixed price under the effective retention and infers no execution. Contingent rebates count only after a reconciled receipt.
- `stressMatched` covers funding on a long spot / short perpetual pair and a custodian release delayed past settlement. It reports unavailable margin and missed settlement, counts the underlying once (the long leg), and makes no default forecast. Version 2 changes:
  - `long_qty` and `short_qty` (default `underlying_qty`) give `net_directional` = (long − short) × price. It is computed, not assumed to be 0.
  - Funding accrues on the short leg. Funding owed reduces margin; any excess is `funding_uncovered`.
  - Funding receivable is `funding_credit_unreconciled`. It is never added to margin, so `unavailable_margin` cannot be negative.
- `tracePtLoop` traces PT units, maturity discount and debt. A repeated edge stops recursion with an `unresolved` amount. So does a node with two or more outgoing edges (`branch_not_traced`, version 2); before, only the first branch was followed. `complete` describes traversal only. It is false whenever a path is unresolved, and `net` then covers the traced part only. At the 1,000-edge work bound (version 3), an open frontier returns `unresolved: {at_node, reason: "step_limit", amount: null}`; the missing economic amount is not known. A terminal path of exactly 1,000 edges is complete. After expiry the value is at face only with conversion evidence; otherwise `pt_value` and `net` are null even if traversal completed. Branch amounts should only be summed when expressed in the same unit; mixed-unit branches are not admitted.
- `ADMISSION_REQUIREMENTS` lists what any later admission needs.

## Residual additions (S15 batch 2, 2026-12-16)

`stressMatched` returns its `assumptions` (long and short quantity, price, funding rate, days, release delay, settlement due day). `custodian` carries `release_delay_days`, `settlement_due_days` and `days_late`, and the result carries the scenario `disclaimer`.

## Version 4 (S07, 2026-12-23)

- `stressMatched` returns `state: "invalid_input"`, the `fields` and no figure for a missing, negative or non-numeric input. Before, an unknown release delay gave `missed_settlement: false`, and days given as text were compared as text, so a release on day 10 counted as in time for day 9.
- `retentionBuffer` counts a rebate id once. One id with two different rows returns `conflicting_rebate` and no buffer.

## Version 5 (2026-12-25): no figure from an unknown input

- `transferCeiling` and `retentionBuffer` return `state: "invalid_input"`, the `fields` and no figure for a missing, unreadable or negative input, and the ceiling also for a missing rules version. A notional is a size. Before, a short position given as a negative notional lowered the requirement and raised the ceiling.
- `tracePtLoop` stops at an edge of another kind (`unknown_edge_kind`) and names edges it never reached (`edges_not_reached`). Before, it passed over both and called the trace complete.
- It also stops at an edge whose amount is missing, unreadable or negative (`unusable_amount`), and gives no value without a face of zero or more (`unresolved_face`). Before, a negative borrow counted as a negative debt and raised `net`.
- `stressMatched` returns `invalid_input` for text that is not a number, as version 4 already promised, and accepts part days.
- Without a discount from 0 to 1 (`unresolved_discount`), or when `expired` is not stated (`unresolved_expiry_unknown`), `pt_value` and `net` are null.
