## Unreleased — Asset-watchlist store, alert metric catalogue, quiet-hour DST fixes (#226, #227, #228)

Fixture-only: no route, migration or cron is changed.

- #226: `worker/lib/asset-watchlist-store-d1.js`, a D1 store for asset
  watchlists on a proposed schema (`test/fixtures/asset-watchlists/proposed-asset-watchlists.sql`).
  It is owner-scoped and stores canonical ids only. Tombstoned items are kept.
  The quota key `asset_watchlist.size` is independent of watched wallets and
  refuses writes until a value is approved. Import is two-step and all or
  none. The contract and the legacy-list retirement plan are in
  `docs/data-contracts/asset-watchlist-store.md`.
- #227: `worker/lib/alert-metrics.js`, the server metric catalogue (only
  metrics with a live source are listed; `400 unsupported_metric` for the
  rest), rule validation against each metric's direction, evaluation over
  the #221 state machine (withheld or stale data loses coverage but never
  breaches), notification content with a model-version-change flag, and a dry
  run labelled as a replay of past data.
- #228: two daylight-saving bugs in quiet hours are fixed. A window ending in
  the repeated hour was quiet again during the repeat. A window that opened
  in the first pass of a repeated hour closed early. There is now an optional
  digest size cap with an overflow summary. The dashboard's "Recent triggers"
  list shows `sent` as success with readable reasons. A standalone
  `test/alert-store-workerd.mjs` runs the `json_each` claim path on workerd's D1.
