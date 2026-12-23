## Unreleased — Missing prices are null, cached prices are dated, a pricing outage is partial (#146, #73)

Owner decision 2026-12-16; all three changes.

- **Unpriced holdings are `null`, never 0.** In `/api/portfolio`, an unpriced
  holding's `priceFiat` and `valueFiat`, and the legacy `price_usd` and
  `value_usd`, are `null`. `priceStatus`/`price_status: "unpriced"` and
  `unpricedReason` say why.
  - Totals already excluded unpriced holdings, so they are unchanged.
  - Dashboards that format a null value still show it as 0 in the response
    currency, the same as before. That rendering is in
    `assets/js/dashboard-portfolio.js`, which #882 is editing, and is left to it.
- **Cached prices carry their date** (`worker/lib/prices.js`). Entries are
  written under `px:v2:` as `{ as_of, status: "observed", prices }`.
  - An entry is served only while `freshness("price_observation")` calls it
    fresh. A stale, undated or future-dated entry is a miss and is fetched
    again.
  - Entries written before this change (old keys, no date) are never read.
  - `priceNative` no longer caches a missing price.
- **A full pricing outage makes the score partial.** `failedInputs`
  (`worker/lib/score-inputs.js`) lists `pricing` when every holding is
  unpriced (`all_unpriced`) or every native-coin holding is (`native_prices`).
  - The result is `partial` with `inputs_failed`, is not stored, and does not
    fire `score_change`.
  - A few unpriced tokens, or one chain's native, among priced holdings are
    not a failure.
- Tests:
  - `test/price-identity.mjs`: null values in both shapes; the six
    dated-cache cases.
  - `test/wallet-score-inputs.mjs`: five unit rules and a prices-only outage
    through `/api/wallet-score`.
  - Mutations caught: serving undated or stale entries (4 FAIL), no outage rule
    (6 FAIL), unpriced back to 0 (2 FAIL).

**Stored datasets show their age in admin health.** The freshness table now
reads the newest wallet score, price and supply as-of from D1. Before, only the
sanctions list had an age. An empty table still reads `unknown-age`.
