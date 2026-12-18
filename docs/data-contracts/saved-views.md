# Saved-view parameter schemas (#233)

The source is `assets/js/view-state.js` (`DefiViewState`), and `test/view-state.mjs` checks it. A saved view stores `{ kind, name, params, params_schema_version, pin_mode, pinned_as_of? }`. The screen URL remains the source of truth. This file lists the parameter schema of each kind.

## Kinds whose screen exists (`SCHEMAS`)

| Kind | Path | Version | Pinnable | Keys |
|---|---|---|---|---|
| `index` | `/research/` | 2 | yes | `cohort`, `as_of`, `class`, `band`, `status`, `q`, `sort` |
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
- **Missing keys.** A required key that is absent is reported in `missing`. The screen then shows its own empty state, for example "No portfolio chosen", and no substitute value is used.
- **Unchanged rules.** Unknown and invalid keys are dropped and listed. Defaults and transient keys are dropped silently. Canonical order is schema order.

## Additional kinds from the review branch

`portfolio` is a second kind on `/research/portfolio/`. It pins `run` to a stored look-through id (`lkt_` plus 32 hex), not a date. `portfolio_exposure` stays non-pinnable and is what the current page reads.

`review_queue` (`/research/review/queue/`) stores the parameters `parseItemQuery` accepts. It has no pin. `incident_queue` stays in `PROPOSED_SCHEMAS` until that screen exists; its filters are sets, so the same values in any order save as one view.

## Not covered here
- The server handler and the `saved_views` table (S03 route and migration).
- The tier key for how many views a user may save (#223).
- The "what changed" badge for the portfolio and watchlist kinds. It needs snapshots that those screens do not have.
