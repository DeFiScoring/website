# Performance ledger and hold benchmark (R8, #767)

Module `worker/lib/risk/performance-ledger.js` (`performance-ledger/1`); test `test/risk-performance-ledger.mjs`. Exact rationals.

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
