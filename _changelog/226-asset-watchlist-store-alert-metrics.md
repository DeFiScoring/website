## Unreleased — Asset-watchlist store, alert metric catalogue, quiet-hour DST fixes (#226, #227, #228)

Off by default: the routes answer only when `ACCOUNT_RISK_API_ENABLED` is
`"true"`. They need migration 0060 applied first.

- Migration `0060_asset_watchlists_alert_preferences.sql` (additive) creates:
  - the three asset-watchlist tables from #897's proposal, unchanged;
  - `subject_alert_rules`, which stores threshold rules on assets, watchlists
    and portfolios;
  - `alert_preferences`, which stores quiet periods and per-channel overrides.
- `worker/handlers/account-risk-v1.js` serves `/api/v1/watchlists/assets…`,
  `/api/v1/alerts/{metrics,rules,rules/dry-run,rules/{id},preferences}`. These
  are the paths the existing asset-watchlist and threshold-rule pages already
  call. Every route needs a session, and owner scope is enforced in SQL.
- `worker/lib/alert-rules-store-d1.js` is the D1 repository behind the
  existing `alert-rules-v1` service. It gives the same answers as the
  in-memory repository, and updates are conditional on the version.
- `worker/lib/alert-preferences.js` refuses an unknown time zone, an equal
  start and end, and a channel the user does not own. Writes need `If-Match`.
- `worker/lib/asset-registry-resolver.js` checks watchlist items against the
  canonical registry:
  - a retired asset is refused with its successor;
  - an ambiguous ticker is not guessed;
  - a missing registry is answered 503.
- Account export includes the new tables. The asset-watchlist store's delete
  no longer relies on foreign-key cascade.
- The alert metric catalogue is `alert-rules-v1.js`. #897's
  `alert-metrics.js`, its test and its contract are removed, because they
  duplicated it and nothing imports them.

Also from #897 (S10R):

- #226: `worker/lib/asset-watchlist-store-d1.js`, a D1 store for asset
  watchlists  (now migration 0060).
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
- Fixed: when the database could not be read, the alert metric list answered that no snapshot was published, and
  saving a rule was refused as an unsupported metric. Both now answer with an error, so the member can try again.
