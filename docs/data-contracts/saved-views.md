# Saved-view parameters (#233)

Module: `assets/js/view-state.js` (`window.DefiViewState`, pure). Tests:
`test/view-state.mjs` (unit), `test/saved-views-a11y.cjs` (index and compare in
Chromium).

**Status:** the client contract for every screen named in #233. Persistence
(`saved_views` table, `/api/v1/views` routes, account export and deletion)
is S03's (#200, #686). Only the index and compare pages read and write views
today; the other screens adopt the menu when their pages read these
parameters.

A saved view is `{ kind, name, params, params_schema_version, pin_mode,
pinned_as_of?, pinned_snapshot_id? }`. It stores parameters and a name only:
no rows, ratings or personal data. The URL stays the source of truth, so
`open(kind, view)` returns the screen's normal URL.

## Canonical form

Schema keys only, in schema order; values trimmed and validated; defaults
removed. Three value shapes:

- **scalar**: one value, checked against `values`, `pattern` or `max`;
- **list** (`list: true`): order is meaningful (the compare picks), so it is
  kept; duplicates are removed;
- **set** (`set: true`): order means nothing (status, severity, type
  filters), so members are sorted and de-duplicated. A set equal to its
  default is removed.

Unknown keys and invalid values are dropped and listed (`dropped[]`), so the
screen can say what it ignored. Transient keys (the open view marker, paging)
are never saved.

## Screens

| `kind` | Path | Keys | Pin |
|---|---|---|---|
| `index` (v2) | `/research/` | `cohort`, `as_of`, `class`, `band`, `status`, `q`, `sort` | `as_of` |
| `compare` (v1) | `/research/compare/` | `ids` (list, ≤ 4), `as_of` | `as_of` |
| `watchlist` (v1) | `/research/watchlists/` | `list` (`awl_…`), `as_of`, `band` (set), `status` (set) | `as_of` |
| `portfolio` (v1) | `/research/portfolio/` | `id` (`prt_…`), `run` (`lkt_…`), `scenario`, `asset_id`, `discount` | `run` |
| `incident_queue` (v1) | `/research/review/incidents/` (proposed) | `status`, `severity`, `subject_type`, `attribution` (sets); `class`, `assignee`, `min_age_ms`, `sort` | none |
| `review_queue` (v1) | `/research/review/queue/` (proposed) | `type`, `state` (sets; default `open,claimed`); `subject_id`, `holder`, `overdue`, `sort` | none |

- The portfolio keys besides `id` and `run` are exactly the ones
  `portfolio-analysis.js` passes to `GET /api/v1/portfolios/{id}/analysis`,
  and `scenario` values are the engine's template ids. The test reads both
  from source.
- The queue keys and values are the ones `worker/lib/reviewer-list.js`
  accepts; the test runs every canonical string and every listed value
  through `parseIncidentQuery` / `parseItemQuery`. `limit` and `cursor` are
  transient: a saved queue view always opens on page one.

## What "pinned" means

| Screen | Live | Pinned |
|---|---|---|
| index, compare, watchlist | the latest research snapshot | `as_of` = `view.pinned_as_of`, a research snapshot date |
| portfolio | the latest look-through run | `run` = `view.pinned_snapshot_id`, a stored look-through run id (`lkt_` + 32 hex, `worker/lib/lookthrough.js`). The run fixes the positions, the price snapshot and the registry version, so the exposure, look-through and concentration are shown exactly as computed then. A date alone would not fix them: positions and prices change within a day. |
| incident queue, review queue | always | not supported: a work queue is live state, not a snapshot. A view saved as pinned opens live with a notice. |

A pinned run or snapshot that is no longer kept is the server's
`410 snapshot_not_retained`; the client shows it and never substitutes
another one without a user action (as for dates today).

**Needs S03:** the analysis route must accept `run` (or
`lookthrough_id`) to serve a stored run, and look-through runs must be
stored (migration). Until then a pinned portfolio view cannot be served.
