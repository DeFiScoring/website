# Research routes: access, states and data sources (S11, #216, #536, #538)

Taken from `origin/main` @ `2bef7707` on 2026-12-14. This map replaces the
page table in `docs/research-ui-handoff.md` (snapshot `727df06`, where every
page was still a candidate). Routes stay under `/research/` (#216): `/assets/`
is the static folder, and established routes are not renamed to match older
issue bodies.

## Pages

| Route | Owner | Access class | Scripts (data path) | Source today | States verified (browser) |
|---|---|---|---|---|---|
| `/research/` index (#217) | S11 | public, signed-out | research-index → research-source | fixture (demo) | loading, empty, stale, partial, unavailable, demo; 1280/390/200% (`research-index-a11y` 135/135) |
| `/research/asset/` detail (#218) | S11 | public | research-asset → research-source | fixture (demo) | tombstone, withheld, history; 1280/390/200% (`research-asset-a11y` 141/141) |
| `/research/compare/` (#219) | S11 | public | research-compare → research-source | fixture (demo); comparability computed by the fixture stand-in | class, model-version and date warnings; 1280/390/200% (`research-compare-a11y` 138/138) |
| `/research/dependencies/` (#518) | S13 | public, signed-out | dependency-explorer → api-client (`dependencies`, `sharedDependencies`) | none: both routes PENDING (S03), page says "not available yet" | 17 states; 1280/390 (`dependency-explorer-a11y` against the library's answers) |
| `/research/rating/` (#220) | S11 | public | research-rating → research-source | fixture (demo) | superseded, corrected, choose; 1280/390/200% (`research-rating-a11y` 117/117) |
| `/research/changelog/` (#220) | S11 | public | research-changelog → research-source | fixture (demo) | covered by `research-rating-a11y` |
| export on asset/compare | S14 (signed-out export) | public | research-export | fixture licence register | `research-export-a11y` 45/45 |
| `/research/watchlists/` | S12/S13 | account | asset-watchlist | account API | not S11 |
| `/research/views/` | S12/S13 | account | views-list, view-state | account API | not S11 |
| `/research/portfolio/`, `/research/portfolio/import/` | S12 | account | portfolio-analysis, portfolio-import | account API | not S11 |
| `/research/alerts/` | S02N | account | alert-inbox | account API | not S11 |
| `/research/alerts/rule/` | S12 | account | threshold-rule | account API | not S11 |
| `/research/review/incident/`, `/research/review/report/` | S13 | reviewer | reviewer-incident, reviewer-report | reviewer API | not S11 |
| `/research/review/verify/` | S13 | public | reviewer-report | reviewer API | not S11 |

Entry: `_config.yml` `research_entry: false`; `_data/nav.yml` carries the
Research items with `flag: research_entry`. It stays off until the owner decides
(S03 applies nav/config). `test/research-journey-a11y.cjs` exits 2 on a build
with the flag off, which is the expected result, not a failure.

## Live API versus what the pages expect

The public read API is served by `worker/handlers/v1/index.js` (`V1_ROUTES`).
Every response is the envelope `{ data, meta, status, links }`
(`worker/lib/read-envelope.js`). `research-source.js` live mode
(`DEFI_RESEARCH_LIVE`, off) was written against the #217–#220 proposals and
does **not** read that envelope. Live mode therefore cannot work as written.

| Page need | Proposed route used by research-source live mode | Served on main | Gap |
|---|---|---|---|
| index rows | `/api/v1/rankings/{cohort}?sort=&page=&band=&status=&class=&q=` | `/api/v1/rankings/{cohort}?limit=&cursor=&include=&as_of=&snapshot=` | Served paging is a cursor, not page numbers; there is no server sort, band, status, class or text filter. Rows carry `subject`, `rank`, `rank_status`, `reason`, `circulating_market_cap`, `tie` and `previous_rank`, but no name, symbol, classes or rating. |
| asset detail | `/api/v1/assets/{id}` + `/timeline` | `/api/v1/assets/{id}`, `/capitalization`, `/capitalization/history`, `/corrections` | No timeline route, and no rating or drivers on v1. |
| compare / peers | `/api/v1/compare`, `/assets/{id}/peers` | none | Not served. Comparability flags exist only in the fixture stand-in. |
| rating permalink | `/api/v1/ratings/{snapshot_id}` | none | Not served (S08 registry). |
| changelog | `/api/v1/methodology/changes` | none (`/registry/changes` is registry lifecycle, not methodology) | Not served. |
| licences | `/api/v1/licences` | none | Not served (#195). |
| symbol search | `bySymbol()` walks fixture pages | `/api/v1/resolve` | `resolve` exists with `resolved / ambiguous / tombstoned / not-found`. Search (#536) should use it. |

`assets/js/api-client.js` (#538) records the served routes as `ROUTES`
(kept equal to `V1_ROUTES` by `test/api-client.mjs`) and the proposed ones
as `PENDING`. A pending route answers `unserved` without a request, so a page
never reads a missing route as "this asset does not exist".

## Decisions needed before live mode (owner / S07 / S08)

1. **Index contract (#217 vs. served rankings).** Either the rankings route
   gains server sort, filters and the display fields (name, symbol, classes,
   published rating), or the index joins `/api/v1/assets/{id}` per row. A
   per-row join means up to 25 requests per page. Recommendation: extend the
   rankings rows server-side, so order and denominators stay server-owned.
2. **Rating on v1 (S08).** Detail, compare and rating pages need the published
   rating and its withheld reason. No v1 route serves them.
3. **Compare (#219).** Comparability flags must come from the server. Until a
   route exists, compare stays fixture-only and labelled demo.

## Shared modules

| Module | Issue | State on main |
|---|---|---|
| `state.js` (`DefiStatus`) | #138 | on main; 9 #119 words plus display states, one live region per view |
| `chart-table.js` (`DefiChartTable`) | #137 | on main; table equivalent, caption with units and as-of, sortable rank table |
| `charts.js` | #534 | on main; catalogue and gap marking still to do |
| `rating-citation.js` | #220 | on main |
| `api-client.js` (`DefiApi`) | #538 | **this branch**: envelope check, typed errors, timeout, cancel, explicit fixture mode |
| shared table module | #535 | not started |
| tokens | #533 | not started; legacy-literal inventory still to do |
| `subject-search.js`, `_includes/research-crumbs.html` | #536 | search behind `research_entry`; shared breadcrumb on every research page ([navigation-map.md](navigation-map.md)) |
