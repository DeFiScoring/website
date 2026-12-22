# Dated FX, payment calendars and unreliable settlement (Assurance X9, #829)

Module `worker/lib/risk/fx-treasury.js` (`fx-treasury/2`); test `test/risk-fx-treasury.mjs`; prototype `prototype/risk-pro/fx-calendar.html`. The single-currency allocator (`cash-allocator.js`) is unchanged and kept as the baseline regression fixture.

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
