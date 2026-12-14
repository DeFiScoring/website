# Scoring currency, and the rows written before it was fixed

## What changed

`GET /api/wallet-score` used to forward its `?fiat=` parameter into the
portfolio it scored. The portfolio pillar buckets size against fixed **dollar**
thresholds ($50 / $250 / $1,000 / $10,000), so the same holdings scored
differently depending on the currency asked for:

| Holdings | Requested | Portfolio pillar | Score |
|---|---|---|---|
| ≈ $100 of ETH | USD | 28 | 513 |
| ≈ $100 of ETH | JPY (¥15,000) | 58 | 554 |
| ≈ $260 of ETH | EUR (≈ €239) | 28 (down from 40) | 513 |

It moved in both directions: currencies worth less than a dollar inflated the
score, currencies worth more deflated it. The rationale also printed the
foreign total with a `$`.

The score is now always computed in USD (`SCORING_CURRENCY` in
`worker/handlers/wallet-score.js`). `?fiat=` is still accepted and echoed back as
`requested_fiat`, so a caller can see it did not apply to the number. Every
persisted row now records `"scoring_currency": "USD"` in `source_json`.

Display currency is unaffected: the dashboard asks `/api/portfolio` for the
user's chosen currency, and that path did not change.

## Which historical rows are uncertain

Measured read-only against production D1 on 2026-12-08:

| | |
|---|---|
| `health_scores` rows | 99 |
| written by `wallet-score` | 95 |
| of those, with no `scoring_currency` | **95** (all of them — the field is new) |
| distinct wallets | 25 |
| date range | 2026-08-16 → 2026-12-07 |
| API keys ever issued | 0 |

So every pre-fix row is undenominated. But the set of rows that could actually
be wrong is much narrower than that:

- **The dashboard, the scheduled re-score and the recommendations endpoint all
  scored in USD.** None of them sends `?fiat=` to this route. Their rows are USD.
- **No API key has ever been issued,** so no key-holder could have passed it.
- That leaves **direct, keyless calls** to the public endpoint with an explicit
  `?fiat=` other than USD — the only path that could have written a non-USD row.

### Evidence that none did, and its limit

A row scored in a currency far from the dollar would store a portfolio total
off by roughly the exchange rate — a JPY row ~150× the wallet's other rows.

- 20 of the 25 wallets have two or more rows.
- **None of them shows even a 3× spread** between its smallest and largest stored
  portfolio total. No row looks like JPY, KRW, INR or any other high-ratio
  currency.

What that test **cannot** see:

- **Currencies near parity with the dollar** — EUR, GBP, CHF and similar. A
  EUR-scored row differs from a USD one by under 10%, which is inside ordinary
  crypto price movement between scans. These cannot be ruled out from stored
  data. They also move the score least: at most one portfolio band, and only for
  a wallet sitting near a threshold.
- **The 5 wallets with a single row,** which have nothing to compare against.
- **1 row with no stored portfolio total.**

Query used, for repeating the check:

```sql
WITH r AS (
  SELECT wallet, CAST(json_extract(source_json,'$.portfolio_health.totalUsd') AS REAL) AS tot
  FROM health_scores WHERE json_extract(source_json,'$.source')='wallet-score'
), w AS (SELECT wallet, COUNT(*) n, MIN(tot) mn, MAX(tot) mx FROM r GROUP BY wallet)
SELECT wallet, n, mn, mx, mx/mn AS spread FROM w WHERE n >= 2 AND mn > 0 ORDER BY spread DESC;
```

## What to do about them

**Do not backfill.** There is nothing to backfill *to*: a stored row cannot be
re-denominated without knowing which currency it was scored in, and the only
evidence that could say — the request that produced it — was never recorded.
Rewriting them on a guess would replace a small, bounded uncertainty with an
unbounded one.

Instead:

1. **Treat pre-fix rows as presumed USD.** It is true of every internal path and
   consistent with all the stored evidence above.
2. **A reader that needs certainty can tell them apart:** a row with no
   `scoring_currency` was written before 2026-12-08. A fresh scan writes a
   denominated row, so any wallet that matters can be made certain by scanning it
   again.
3. **Do not mix them into a cross-currency comparison** — there are none in the
   product today, and none should be built on these rows.

If a specific wallet's history is disputed, rescan it and compare the new,
denominated score against its last undenominated one. A difference larger than
ordinary price movement between those two dates would point to a non-USD row.

## Display currency when the rate is unavailable (#73, fixed)

`usdToFiatRate()` used to return **1** when the USD→currency rate could not be
fetched, so on the display path (`/api/portfolio`) a JPY user saw ¥500 for $500
of ETH, 150× too low, with no error. The rate is now a data-status value
(`worker/lib/fx.js`): when it is unavailable the whole portfolio is priced in
USD and the response says so — `fiat: "USD"`, `requested_fiat: "JPY"`,
`fx: { status: "unavailable", reason, … }`. When it is available, `fx` carries
the `rate`, its `as_of` and `source`. The dashboards format figures in the
response's `fiat`, never in the local preference alone, and note the fallback.
It never affected the score. The rate is still read from a USD-stablecoin quote
(a depeg would skew it); sourcing it from a fiat FX observation is #168.
