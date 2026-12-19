## Unreleased — display currency never mislabelled (#882, #73)

- Risk profiler heatmap (`assets/js/charts.js`) formats values in the
  portfolio response's `fiat` instead of a literal `$`, shows unpriced
  positions as unpriced, and notes when the requested rate was unavailable.
- Dashboards treat a response without `fiat` as USD, never as the locally
  preferred currency.
- `/api/defi` reports `fiat: "USD"` (its totals are USD) with
  `requested_fiat` and an `fx` object (`unavailable`, reason `usd_only`, for a
  non-USD request) instead of echoing the requested currency.
- `/api/onchain/snapshot?fiat=`: `price_usd`/`value_usd` are always USD;
  `price`/`value` are in `fiat` (the requested currency only with an observed
  rate). A holding with no usable price is `unpriced` with null values, not 0.
- api.md §3.D documents `/api/portfolio` (the `*_usd` legacy fields hold
  amounts in `fiat`), `/api/defi` and `/api/onchain/snapshot` currency
  semantics; `docs/data-status.md` lists the per-surface FX rule.
- `test/fx-status.mjs`: charts.js under `vm`, `/api/defi`, snapshot and the
  FX-unavailable matrix row (API, UI, alert, export).
