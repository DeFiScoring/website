# Saved-view parameter schemas (#233)

The source is `assets/js/view-state.js` (`DefiViewState`), and `test/view-state.mjs` checks it. A saved view stores `{ kind, name, params, params_schema_version, pin_mode, pinned_as_of? }`. The screen URL remains the source of truth. This file lists the parameter schema of each kind.

## Kinds whose screen exists (`SCHEMAS`)

| Kind | Path | Version | Pinnable | Keys |
|---|---|---|---|---|
| `index` | `/research/` | 2 | yes | `cohort`, `as_of`, `class`, `chain` (CAIP-2), `band`, `status`, `q`, `sort` |
| `compare` | `/research/compare/` | 1 | yes | `ids` (up to 4, in order), `as_of` |
| `portfolio_exposure` | `/research/portfolio/` | 1 | **no** | `id` (required, `prt_…`), `scenario` (the active scenario templates), `asset_id`, `discount` (0 to 1) |
| `watchlist` | `/research/watchlists/` | 1 | **no** | none: the screen reads no URL parameters, so a view of it is a named link |

The portfolio keys are exactly the ones `portfolio-analysis.js` reads from the URL. The `scenario` values are the active templates in `worker/lib/scenarios.js`. The test compares both lists.

## Kinds whose screen is not built (`PROPOSED_SCHEMAS`)

For these kinds, `canonical()` validates parameters, so a server can check saved views before the page exists. `open()` and `href()` return no link, and `open()` adds the note "This screen is not available yet". The views list already shows such a view without a link.

| Kind | Screen | Keys |
|---|---|---|
| `concentration` | not built (#230) | `id` (required), `by` (the look-through dimensions; default `underlying`) |
| `incident_queue` | not built (#232) | `status`, `severity`, `subject_type`, `class`, `attribution`, `assignee`, `sort`. These are the saveable parameters of `GET /api/v1/review/incidents` (PR #836). `cursor` and `limit` are paging, so they are transient. |

## Rules
- **Non-pinnable screens.** A view of a screen with `pinnable: false` that was saved as pinned opens on current data, with a notice. It never carries `as_of`. Portfolio exposure is computed from the user's current holdings, and there is no stored portfolio snapshot to pin to. Whether portfolios should gain snapshots is an open product decision for #224/#233.
- **Pinned without a date.** A view saved as pinned on a pinnable screen with neither `pinned_as_of` nor `params.as_of` opens nowhere: `href` is `null` and the note asks the user to open it on current data or choose a snapshot. It never falls back to live data silently (added 2026-12-16).
- **Missing keys.** A required key that is absent is reported in `missing`. The screen then shows its own empty state, for example "No portfolio chosen" ("Portfolios are not available yet" while `portfolios_page` is off), and no substitute value is used.
- **Unchanged rules.** Unknown and invalid keys are dropped and listed. Defaults and transient keys are dropped silently. Canonical order is schema order.

## Additional kinds from the review branch

`portfolio` is a second kind on `/research/portfolio/`. It pins `run` to a stored look-through id (`lkt_` plus 32 hex), not a date. `portfolio_exposure` stays non-pinnable and is what the current page reads.

`review_queue` stores the parameters `parseItemQuery` accepts. It has no pin. `review_queue` and `incident_queue` stay in `PROPOSED_SCHEMAS` until those screens exist (#235, #232), so a view of either is saved without a link. Their filters are sets, so the same values in any order save as one view.

## Server (migration 0064)

Table `saved_views`, store `worker/lib/saved-views-d1.js`, handler `worker/handlers/saved-views.js`. The store imports `assets/js/view-state.js`, so the server and the screens check filters with the same code.

**Off by default.** The routes answer the dispatcher's typed 404 until `SAVED_VIEWS_API_ENABLED` is exactly `"true"`. To switch them on, the owner applies `0064_saved_views.sql`, then sets the variable in `wrangler.jsonc`.

| Method | Path | Answer |
|---|---|---|
| GET | `/api/v1/views?kind=` | `{ views[], quota }`. Each view has `retained` and `nearest_retained_as_of`. |
| POST | `/api/v1/views` | `201` with the view, plus `notes` and `dropped`. Refusals: `400 invalid_params {fields}`, `400 not_pinnable`, `402 limit_reached`, `409 name_taken`, `410 snapshot_not_retained {nearest_retained_as_of}`, `503 quota_not_configured` |
| PATCH | `/api/v1/views/{id}` | `{ name?, is_default?, opened? }`. All of it applies, or none. |
| DELETE | `/api/v1/views/{id}` | `204` |
| GET | `/api/v1/views/{id}/changes` | `{ since, changed_rows, snapshot_from, snapshot_to, filters_not_applied }`. Refusals: `409 not_live`, `409 changes_not_available`, `409 no_snapshot` |

- **Session and owner.** Every route needs a session. Another account's view is 404, like a missing one.
- **Filters.** Under the current schema version an unknown or invalid filter is refused. Under an older version it is migrated, and what no longer applies is dropped and listed.
- **Pins.** A pin is the date of a published risk snapshot (`risk_snapshots`, #179) for the view's cohort. A date with none is refused with the nearest kept date. Nothing is substituted. If a snapshot is revised, the date opens the latest revision; `pinned_snapshot_id` keeps the one the date named when the view was saved.
- **Portfolio pins.** A `portfolio` view is pinned with `params.id` and `params.run` (`lkt_…`), without `as_of` or `depth`. The run must be stored for the caller's own portfolio (migration 0066), otherwise the answer is `410` with no nearest date. `pinned_as_of` is the run's date. The page reads that run only, and says so when it is gone. The page's Stored runs list (`GET /api/v1/portfolios/{id}/lookthrough/runs`) gives the runs to choose from.
- **What changed.** Assets whose band or status differs between the snapshot current when the view was last opened (or saved) and the current one. An asset counts when it matches the view's filters in either. One that joined or left is not counted. Snapshots hold no names, so a text search is not applied and is listed in `filters_not_applied`. With no earlier snapshot the answer is a refusal, never zero.
- **Limits.** `saved_views.count` is 5 on Free, 50 on Pro, 500 on Plus and 100000 on Enterprise (`worker/lib/tiers.js`, set by the owner on 2026-12-22). If the value were missing, a save would be refused, never allowed by default.
- **Stored data.** The name and the parameters, never result rows. A text search or a subject id in a filter is stored as typed. Account export has a `saved_views` section, and account deletion removes the rows.

## Not covered here
- The "what changed" badge for the portfolio and watchlist kinds. It needs snapshots that those screens do not have.
