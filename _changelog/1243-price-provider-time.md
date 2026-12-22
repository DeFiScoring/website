## Unreleased — Refuse explicitly stale spot-price observations (#1243, #119)

- Native and token spot prices now request CoinGecko observation timestamps; explicitly stale, malformed or excessively future-dated CoinGecko and DefiLlama quotes are rejected. A recent cache receipt cannot renew a provider timestamp. Existing scalar and per-currency map contracts are retained, with the original time carried on dated entries.
- Three stale-price expected failures are retired with stricter regression checks. The two source-tier allowances remain outstanding; timestamp-omitting replies still use the existing request-time compatibility behavior pending contract review.
