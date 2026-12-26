# Performance ledger and hold benchmark (R8, #767)

Module `worker/lib/risk/performance-ledger.js` (`performance-ledger/3`); test `test/risk-performance-ledger.mjs`. Exact rationals.

- `returns({opening, periods})`: closing value, time-weighted `strategy_return` and `investor_pnl`. Withheld on zero starting capital or a missing mark.
- `moneyWeighted(flows)`: the per-period IRR, reported only when it is unique (exactly one sign change). Otherwise `money_weighted_not_unique`.
- `rewardStep()`: income is the increase of the cumulative accrual counter. Collecting a receivable is cash, never income.
- `netReturn()`: gross gain less each explicit charge line.
- `wrapperAttribution()`: share growth (at the opening price) plus price effect (on the closing underlying) equals the change in value, reconciled to the direct position.
- `rollForward()`: opening + lines = computed closing within a versioned ownership boundary. Matched internal transfers net to zero, and costs are their own lines. FX converts to the reporting currency.
  - The comparison is blocked by `closing_mismatch`, `missing_flow_mark`, `unresolved_ownership`, `zero_starting_capital`, `missing_fx`, `ownership_boundary_unversioned` or `versions_missing`.
  - Source, charges, benchmark and policy versions are attached frozen.
- `holdBenchmark()`: the same opening basket held, valued at closing prices.
- `realizedFromQuote()`: a quoted APY is always withheld as performance.

## Residual additions (S15, 2026-12-16)

`flowMatchedBenchmark({ opening, basket, marks, flows_after })` invests the portfolio's external flows in the benchmark basket at the same marks. A missing, zero or negative price withholds it. `comparePerformance(path, bench)` reports excess time-weighted return and excess P&L only when both sides have the same sub-periods and the same flows at the same marks; otherwise it is withheld with `flow_timing_mismatch`. Fixture: 100, +20%, +900, −10% against a basket at 1 → 1.1 → 1 gives the benchmark 10,100/11, time-weighted 0 and P&L −900/11; the excess is 2/25 and −2/11.

## Residual additions (S15 batch 2, 2026-12-16)

In `rollForward`, internal transfers must net to zero within the boundary, otherwise the comparison is blocked with `unmatched_internal_transfer`. Outflow kinds (cost, fee, withdrawal, trading_cost, management_fee) are stated as positive magnitudes. A negative outflow, the signed convention of `returns()`, blocks with `sign_convention` and is never turned into an inflow.

## Version 2 (S07, 2026-12-23)

- `moneyWeighted` searches growth from one millionth to a million times per period. Outside that range it returns `money_weighted_out_of_range`. Version 1 searched from 0.001 to 1,000 and reported a bound as the rate, so a 99.99% loss came out as a gain of 99,900%.
- `returns` withholds with `negative_value` when a sub-period starts, ends or continues below zero.
- `rewardStep` withholds with `counter_decreased` or `invalid_collection`. `netReturn` withholds a missing charge, a negative charge or negative capital.
- `rollForward` accepts only the kinds in `LINE_KINDS`; any other blocks with `unknown_line_kind`. Before, an unknown kind was added as income. It also blocks on `duplicate_line` (one id twice), `invalid_fx`, a negative contribution (`sign_convention`), and `closing_not_observed`. A line with no `ccy` is in the reporting currency.
- `holdBenchmark` withholds an empty basket and a negative price.

## Version 3 (S06, 2026-12-25)

- `returns` withholds with `missing_flow_mark` when `flow_after` is `null`, which means the flow is not known. A flow left out still means there was none. Version 2 read `null` as zero.
- `returns` withholds with `unrecorded_flow` when a stated `start_value` differs from the value the last sub-period closed at. Version 2 ignored `start_value`, so 100 that arrived between two sub-periods without a record came out as a gain of 110%.
- `flowMatchedBenchmark` withholds with `missing_flow_mark` on a `null` flow, and with `benchmark_would_be_short` when a withdrawal needs more of one asset than the basket still holds. A withdrawal is sold at the basket weights; version 2 let the benchmark go short without saying so. `pathFromReturns` refuses a step with neither a return nor a flow.
