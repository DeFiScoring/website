# Dated FX, payment calendars and unreliable settlement (Assurance X9, #829)

Module `worker/lib/risk/fx-treasury.js` (`fx-treasury/4`); test `test/risk-fx-treasury.mjs`; prototype `prototype/risk-pro/fx-calendar.html`. The single-currency allocator (`cash-allocator.js`) is unchanged and kept as the baseline regression fixture.

- Calendars: `isBusinessDay` and `nextBusinessDay` use weekends plus per-calendar holidays. `settlementWindow(instruction_at, route)` gives the earliest and latest credit instants for a route `{tz, cutoff, credit_time, min_bd, max_bd, calendar, guaranteed}`. An instruction after the local cutoff or on a non-business day starts on the next business day, and the window is DST-safe through `localInstant`.
- FX: versioned dated rates `{pair, bid, ask, as_of, version, executable}`.
  - `convert` sells the base at the bid or buys it at the ask, with fees as a separate amount.
  - `costToAcquire` is the inverse: the cost of buying the target currency.
  - Indicative (non-executable) rates are never used. No route gives `unvalued`.
- `obligationView(obligation, legs, rates, {at, rate_view})` puts each leg in one bucket: `settled`, `guaranteed_by_deadline`, `conditional`, `restricted`, `late` or `unknown`.
  - Usable cash follows the **credit** time; spendable = settled + guaranteed only.
  - An unvalued leg makes the shortfall `null`.
  - `rate_view: "restated"` applies later rates while the original view is kept.
- `shareBalance` consumes one balance once, earliest deadline first. `annexRows` and `reconcile` reconcile the calendar and the exported annex bijectively by currency, due date and obligation. Duplicate keys on either side, missing or extra keys, mismatched buckets, shortfall (including null versus zero) or original/restated rate-view label fail reconciliation.

## Refusals and boundaries (version 4)

No answer depends on the order of an input list. When an input cannot be used, the answer says why and gives no number.

| Case | Answer |
| --- | --- |
| Two different quotes of one pair on the newest date | `conflicting_rates`; the leg is unvalued |
| Newest quote has a zero or negative price, or a bid above its ask | `invalid_rate`; an older quote is not used instead |
| Quotes both ways round (`EUR/USD` and `USD/EUR`) | The newest date wins. On one date, the quote in the direction of the conversion is used |
| Rate older than `max_rate_age_ms` (`max_age_ms` in `convert`) | `stale_rate`. There is no default limit: each row states `rate_as_of` |
| Fees at or above the proceeds | `fee_exceeds_proceeds`, never a negative amount |
| Leg or obligation id listed twice | Counted once when the terms are the same; `conflicting_leg` or `conflicting_obligation` when they differ |
| `credited_at` after the valuation time | Not settled. The route's window decides, or `conditional` without a route |
| A route's latest credit time is at or before the valuation time and no receipt is on record | Bucket `unknown`, reason `receipt_overdue`. Not spendable, also on a guaranteed route. Without `restated_at`, a restated view tests this at `at` |
| `instruction_at` after the valuation time | `conditional`, reason `not_yet_instructed`, also on a guaranteed route: a route guarantees what it was sent, not a plan. Not spendable |
| An obligation that cannot be valued, in `shareBalance` | Takes nothing. Every later row names it in `after_unvalued`: there `used` is the most that could be funded and the shortfall the least |
| Route bounds that are crossed, negative or fractional | Window `unknown`, reason `route_bounds_invalid` |
| No holiday calendar, or a date past `calendar.covers` | Window `unknown`. Weekends alone are never assumed |

- Equality: a credit exactly at the deadline is on time, a rate dated exactly at the valuation time is used, and an instruction exactly at the cutoff starts the next business day.
- `costToAcquire` takes the same `fee_bps` and `fee_fixed` as `convert`, and is its exact inverse. An obligation in `shareBalance` may carry `fx: { fee_bps, fee_fixed }`.
- `rate_view: "restated"` takes an optional `restated_at`. With it, only rates and credits dated by then are used. `known_by` states the cutoff, and is `null` when every supplied row was used.
- Amounts are exact rationals, such as `"25/2"`. Rounding is for display only.

`scripts/oracle/fx_treasury_oracle.py` is a separate implementation in Python (`Fraction` and `zoneinfo`). Its 120 artificial cases are frozen in `test/fixtures/risk-fx-treasury-oracle.json`, and the suite compares every one. Run the script to check the file, or with `--write` to regenerate it.
