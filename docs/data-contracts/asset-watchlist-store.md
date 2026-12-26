# Asset-watchlist store (#226) — contract v1.0.0

`worker/lib/asset-watchlist-store-d1.js` is the D1 persistence for asset
watchlists: user-scoped, named lists of canonical asset ids. It is separate
from **watched wallets** (`watched_wallets`, 0012) and from the **legacy
wallet-keyed list** (`watchlists`, 0002). Neither of those tables is read or
written here.

**Status: tables in migration 0060; routes behind a variable.** The routes are
in `worker/handlers/account-risk-v1.js` (contract
`docs/data-contracts/account-risk-v1.md`). They are mounted in `handleV1` and
answer only when `ACCOUNT_RISK_API_ENABLED` is `"true"`, which is off until 0060
is applied. Tests: `test/asset-watchlist-store-d1.mjs` (node:sqlite shim, 0060
on top of every earlier migration), `test/account-risk-v1.mjs` (the routes) and
the watchlist case of `test/alert-store-workerd.mjs` (workerd D1).

`deleteForUser` deletes the items explicitly before the lists, so the result
does not depend on foreign-key enforcement.

## Tables (migration 0060)

| Table | Key | Notes |
|---|---|---|
| `asset_watchlists` | `id` (`awl_…`) | `user_id` → `users(id)` ON DELETE CASCADE; `name` 1–100 characters, unique per user |
| `asset_watchlist_items` | `(list_id, asset_id)` | `asset_id` must be an `ast_…` id; `note` ≤ 500; `added_at`; `added_snapshot_id` (the snapshot current when added, for "change since added") |
| `asset_watchlist_visits` | `user_id` | `last_visit_at`, `previous_visit_at` (for "change since last visit") |

## Rules

- **Owner-scoped.** Every call takes the signed-in user id. Another user's list
  answers `404 not_found`, the same as a missing one.
- **Canonical ids only.** The caller injects a resolver (`byId`, and for
  imports `bySlug`, `bySymbol`, `byContract`). A ticker, slug or contract
  string is never stored; an id the resolver does not know is
  `404 unknown_asset`.
- **Tombstoned assets are kept.** An item already on a list stays there after
  its asset is retired, and `listLists()` returns it with its `lifecycle`
  (status and `successor_id`). Adding a retired id is refused with
  `409 asset_retired` and the `successor_id` (proposal; the product owner may
  prefer to allow it).
- **Quota key `asset_watchlist.size`.** It counts the user's
  `asset_watchlist_items` rows and nothing else. Watched wallets keep
  `watchlist.size` (`worker/handlers/quota.js` counts `watched_wallets`); the
  test fills one and shows the other still accepts writes. The limit is passed
  in by the caller from `worker/lib/tiers.js` (5, 50, 500 or 100000 by plan,
  set by the owner on 2026-12-22). With no finite limit every add is refused as
  `503 quota_not_configured`, never allowed by default. Over the limit:
  `402 { error: "limit_reached", quota_key: "asset_watchlist.size", current, used, limit }`
  (read by `assets/js/access-state.js` as `quota_exhausted`). The count and the
  insert are one statement, so two concurrent adds cannot both take the last
  slot.
- **Import has two steps.** `importItems({ source: "legacy"|"local", items,
  dry_run, list_id, limit })`. Without `dry_run: false` it is a preview and
  writes nothing. The preview answers `{ imported[], unmatched[] }`, where
  `unmatched[].reason` is `ambiguous`, `unknown_asset` or `unsupported_kind`.
  The #226 fixture (one slug, one ambiguous symbol, one unknown contract) gives
  1 imported and 2 unmatched. A confirmed import writes all matched items or
  none (`402` if they would pass the limit), and a second confirm writes
  nothing more (`already_present[]`).
- **Bounded parameters.** Id lists are bound as one JSON array through
  `json_each`, so a 150-item import binds a fixed number of parameters (D1
  allows 100).
- **No browser storage.** This is the only write path; the client
  (`assets/js/asset-watchlist.js`, `asset-watchlist-page.js`) never writes a list locally.

## Methods

| Method | Route it backs (#226 contract) | Errors |
|---|---|---|
| `listLists(user)` | `GET /api/v1/watchlists/assets` | — |
| `createList(user, {name})` | `POST /api/v1/watchlists/assets` | 400, 409 `duplicate` |
| `renameList(user, list, {name})` | `PATCH /api/v1/watchlists/assets/{list_id}` | 400, 404, 409 |
| `deleteList(user, list)` | `DELETE /api/v1/watchlists/assets/{list_id}` | 404 |
| `putItem(user, list, asset, {note, snapshot_id, limit})` | `PUT …/{list_id}/items/{asset_id}` (idempotent; updates the note) | 400, 402, 404 `unknown_asset`, 409 `asset_retired`, 503 `quota_not_configured` |
| `removeItem(user, list, asset)` | `DELETE …/{list_id}/items/{asset_id}` | 404 |
| `importItems(user, {...})` | `POST /api/v1/watchlists/assets/import` | 400, 402, 404 |
| `quota(user, limit)` | the `asset_watchlist.size` row of `GET /api/quota` | — |
| `recordVisit(user)`, `lastVisit(user)` | `last_visit_at` in the GET answer | — |
| `exportForUser(user)` / `deleteForUser(user)` | account export and deletion (#255) | — |

The handler adds what the store does not hold: the session check
(`requireSession`: signed-out, revoked and expired sessions are refused before
the store is called), the ratings, rank and cap (next section), and the quota value from the
tier.

## What the GET answer adds to each item

`worker/lib/asset-watchlist-read.js` adds the published ratings (#226, #719):

| Field | Value |
|---|---|
| `rating` | the rating published now: `{ status, value, band, withheld_reason, horizon, as_of, snapshot_id, model_version }`, or null |
| `rating_at_added` | the rating that was current when the asset was added, or null |
| `rating_at_last_visit` | the rating that was current at `last_visit_at`; absent on the first visit |
| `coverage_state`, `coverage_since` | `lost` when the asset was rated before and is not now, and the publication that ended it |
| `critical_condition` | as on the published item |
| `rating_unavailable` | `store_unavailable` or `integrity_error`: the ratings could not be read, and no rating field is sent |
| `name`, `symbol`, `lifecycle` | from the registry; a retired asset keeps its last name, with its successor and the date |

- **What was current** is read from the pointer log, so a rollback is followed
  and a correction does not rewrite what the user saw. The earlier figure then
  carries `corrected: true`.
- **An asset in several cohorts** shows the newest publication that holds it.
- **A visit** ends after 30 minutes without a request (`VISIT_GAP_MS`,
  provisional), so a reload does not erase the comparison. `?visit=0` reads
  the lists without a visit; the Watch control on other pages uses it.
- **Rank and market cap** come from the published ranking that holds the asset:
  `rank`, `rank_status`, `rank_reason`, `cap_usd`, `cap_status`, `cap_as_of`.
  An asset in none is `unranked` with `not-in-a-published-snapshot`. If the
  rankings could not be read these fields are left out, and the page says "Rank
  not loaded".

## Legacy wallet-keyed list: retirement plan

The legacy list is `watchlists` (0002), served by `handleWatchlistGet/Put/Delete`
in `worker/handlers/watchlist.js` (route in `worker/index.js` at
`url.pathname.startsWith("/api/watchlist/")`), used only by `assets/js/watchlist.js` on the
dashboard home (`<div id="defi-watchlist">`), and included in the address
export and deletion (`worker/index.js` 2447 and 2527). Steps, each its own PR:

1. **Ship the new tables and routes.** Done in the 0060 PR: tables, routes
   (behind `ACCOUNT_RISK_API_ENABLED`), and the `asset_watchlists` and
   `asset_watchlist_visits` sections of `worker/lib/account-export.js`. Still
   open (S03): explicit deletes in `handleAccountDelete` (`worker/index.js`),
   which relies on the users(id) cascade for these tables today.
2. **Read-only window.** `PUT` and `DELETE /api/watchlist/{wallet}` answer
   `410 { error: "legacy_watchlist_read_only", successor: "/api/v1/watchlists/assets" }`;
   `GET` keeps answering. The widget shows a banner linking to
   `/research/watchlists/`, where the import preview (already built) offers the
   legacy rows. Server-side legacy rows are offered only to a signed-in user who
   has linked that wallet (`wallet_connections`), because the legacy table is
   keyed by wallet, not user. The window length is an **owner** decision
   (proposal: 30 days after the new page ships).
3. **Removal.** Delete the route, the three handlers, `assets/js/watchlist.js`
   and its mount in `dashboard/index.html`; update `test/watchlist.mjs` and
   `test/dsar.mjs`. Keep the `watchlists` table and its address-export and
   deletion lines until a later migration drops it, so data-subject requests
   still cover rows written before removal.
4. **Nav.** "Asset watchlists" (`/research/watchlists/`) and "Watched wallets"
   (`/dashboard/watchlist/`) as separate entries in `_data/nav.yml` (shared;
   S03).

Rollback at any step: hide the new page; the legacy widget stays until step 3.
