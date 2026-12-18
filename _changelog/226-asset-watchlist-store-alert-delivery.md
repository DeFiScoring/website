## Unreleased — Asset-watchlist store, quiet-hour DST fixes and digest cap (#226, #228)

Fixture-only: no route, migration or cron is changed.

- #226: `worker/lib/asset-watchlist-store-d1.js`, a D1 store for asset
  watchlists on a proposed schema (`test/fixtures/asset-watchlists/proposed-asset-watchlists.sql`).
  It is owner-scoped and stores canonical ids only. Tombstoned items are kept.
  The quota key `asset_watchlist.size` is independent of watched wallets and
  refuses writes until a value is approved. Import is two-step and all or
  none. The contract and the legacy-list retirement plan are in
  `docs/data-contracts/asset-watchlist-store.md`.
- #228: two daylight-saving bugs in quiet hours are fixed. A window ending in
  the repeated hour was quiet again during the repeat. A window that opened
  in the first pass of a repeated hour closed early. There is now an optional
  digest size cap with an overflow summary. A policy override that leaves
  `digest_max_items` out keeps the default cap of 50; only an explicit `null`
  sends one uncapped digest. The dashboard's "Recent triggers"
  list shows `sent` as success with readable reasons. A standalone
  `test/alert-store-workerd.mjs` runs the `json_each` claim path on workerd's D1.
