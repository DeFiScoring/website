# Signed-in risk routes: asset watchlists, subject alert rules, alert preferences (#226, #227, #228)

Handler: `worker/handlers/account-risk-v1.js` (`handleAccountRiskV1`). Tests:
`node test/account-risk-v1.mjs` (77 checks, node:sqlite D1 shim, synthetic users,
the #152 registry fixtures, no network) and `node test/v1-dispatch.mjs`.

## Activation

The routes are declared in `ACCOUNT_RISK_ROUTES` (this module) and dispatched
by `handleV1` (`worker/handlers/v1/index.js`), so every `/api/v1` path still has
one dispatcher. They are not in `V1_ROUTES`. That registry stays the list of
public reads that the API client and the contract index treat as served. The
routes answer **only when `ACCOUNT_RISK_API_ENABLED` is exactly `"true"`**.
Otherwise each path gets the dispatcher's typed 404, the same answer as before
the routes existed. `worker/index.js` is not changed.

To switch them on, both of these are owner / session 03 steps:

1. Apply migration `0060_asset_watchlists_alert_preferences.sql` to the
   production D1 (`npm run migrate:remote`).
2. Set `ACCOUNT_RISK_API_ENABLED = "true"`. It is a plain variable, so it goes in
   `wrangler.jsonc` `vars` (a shared file, claimed on #200). A value set only in
   the dashboard is lost on the next deploy (S03's note on #255, 7740102596).

If the variable is set before the migration is applied, these routes answer 500
from D1, and nothing else is affected.

## Routes

| Method | Path | Answer |
|---|---|---|
| GET | `/api/v1/watchlists/assets` | `{ ok, lists[], quota, last_visit_at }`, with [the ratings of each item](asset-watchlist-store.md); records the visit unless `?visit=0` |
| POST | `/api/v1/watchlists/assets` | `201 { list }`; `409 duplicate` |
| POST | `/api/v1/watchlists/assets/import` | preview (`dry_run` not false) or confirm; `source: "legacy"` is `409 legacy_import_not_available` |
| PATCH | `/api/v1/watchlists/assets/{list_id}` | rename |
| DELETE | `/api/v1/watchlists/assets/{list_id}` | `204` |
| PUT | `/api/v1/watchlists/assets/{list_id}/items/{asset_id}` | `201` on add, `200` if already there (idempotent). Errors: `404 unknown_asset`, `409 asset_retired {successor_id}`, `402 limit_reached`, `503 quota_not_configured`, `503 registry_unavailable` |
| DELETE | `/api/v1/watchlists/assets/{list_id}/items/{asset_id}` | `204` |
| GET | `/api/v1/alerts/metrics?subject_type=` | the `alert-rules-v1` catalogue: live metrics, plus unavailable ones with reasons |
| GET/POST | `/api/v1/alerts/rules` | the list (v1, then legacy wallet rules read-only, channels, quota) / create. A channel is `{ id, kind, label, destination_masked, verified }`: first letter and domain of an email address, last four digits of a chat id, origin of a webhook; `null` when the mask would show nothing |
| POST | `/api/v1/alerts/rules/dry-run` | a replay labelled as such; no stored history gives `available: false, reason: no_history` |
| PUT/DELETE | `/api/v1/alerts/rules/{id}` | `If-Match: <version>`; a stale version is `409 stale_version` |
| GET | `/api/v1/alerts/preferences` | `{ configured, version, prefs, updated_at, effect }`; with no row, `effect: "no_quiet_period"` |
| PUT | `/api/v1/alerts/preferences` | `If-Match` is required (`428` without it; send `0` for the first write); `422 invalid_preferences {fields}`; `409 stale_version` |

## Rules

- **Session first.** Every route runs `requireSession` before it reads any
  store. A missing, forged or expired session, or a suspended user, gets 401.
- **Owner scope is in SQL.** Another user's list, item, rule or preferences
  are 404, the same as a missing one. Every store statement carries `user_id`.
- **No guessing on assets.** Items are canonical `ast_…` ids. The handler
  prefetches them from the registry (`worker/lib/asset-registry-resolver.js`):
  - a tombstoned asset is refused with its successor;
  - an ambiguous ticker is reported `ambiguous`;
  - a `chain:0x…` or slug legacy item is `unknown_asset` (the registry has no
    slug key and no chain-slug map);
  - a missing registry is `503 registry_unavailable`, never "not found".
- **Quota.** `asset_watchlist.size` is 5, 50, 500 or 100000 by plan
  (`worker/lib/tiers.js`, set by the owner on 2026-12-22). It never counts
  against `watchlist.size` (watched wallets). If the value were missing, adding
  an item would be `503 quota_not_configured`, never allowed by default.
- **Missing data is not safe.** Rules are offered only on metrics with a live
  source. Today that is `coverage` once a snapshot is published: no class has
  a gate-passed model, and portfolios have no recorded series. A gap in a dry
  run is reported as a gap, never as a clear.
- **No secrets in answers.** Channels are listed as id, kind, label and
  verified. Destinations and verification tokens are never selected.
- **Nothing is sent.** These routes store rules and preferences. Evaluation
  and delivery are the scan loop's job (S07 #293; #906 for the durable send
  claim).

## Account data (#255)

`worker/lib/account-export.js` has the sections `asset_watchlists`,
`asset_watchlist_visits`, `subject_alert_rules` and `alert_preferences`. Each
is a list, so `[]` means none and `null` means the read failed. Account
deletion removes the 0060 rows through the users(id) cascade. The explicit
deletes in `handleAccountDelete` (`worker/handlers/account-data.js`) are a session 03 request on
#200.

## Not in this slice

- Server-side legacy wallet-list import, which needs wallet proof.
- The published-history source for dry runs.
- Evaluating `subject_alert_rules` on snapshot publish.
- Delivery reading `alert_preferences`.
- The preferences screen.
- The 410 read-only window for `/api/watchlist/{wallet}`.
- Separate nav entries (`_data/nav.yml`, S03).
