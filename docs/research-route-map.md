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
(`worker/lib/read-envelope.js`). Live mode (`DEFI_RESEARCH_LIVE`, off; no page
sets it) reads these routes through `assets/js/research-live.js`, which
`research-source.js` fetches only when live mode is on. There is no fallback to
demo data. `test/research-live.mjs` runs it against the real handlers, and
`test/research-live-a11y.cjs` checks what the pages show.

| Page need | Served route live mode reads | Still missing |
|---|---|---|
| index rows | `/rankings/{cohort}?include=all` (every page of one snapshot), `/rankings/{cohort}/snapshots`, `/assets?as_of=` for names, tickers and classes | Rows carry no name or rating and the route has no server sort or filter. The page loads the whole snapshot, filters it in the browser and says on each row that the rating is not in this list. |
| asset detail | `/assets/{id}`, `/capitalization`, `/capitalization/history`, `/evidence`, `/entities/{id}` | No timeline route; the page says so. Contributions are null (no model publishes them). |
| rating permalink | `/assets/{id}/evidence?snapshot=` | The final permalink route (#220) is undecided. |
| compare / peers | none | Not served. The pages say so and send no request. |
| changelog | none (`/registry/changes` is registry lifecycle, not methodology) | Not served. |
| licences | none | Not served (#195). The asset page therefore links the files the server builds (`/evidence?format=json` and `csv`), which apply the register themselves. |
| symbol search | `/resolve?ticker=` | None; every match is listed. |

`assets/js/api-client.js` (#538) records the served routes as `ROUTES`
(kept equal to `V1_ROUTES` by `test/api-client.mjs`) and the proposed ones
as `PENDING`. A pending route answers `unserved` without a request, so a page
never reads a missing route as "this asset does not exist".

## Decisions needed before live mode (owner / S07 / S08)

1. **Index contract (#217 vs. served rankings).** Live mode works without a
   change, by reading the whole snapshot and the asset directory (500 and 200
   rows a request, 40 requests at most). It cannot show ratings in the list:
   ranking cohorts and risk cohorts have different identifiers and snapshots.
   Recommendation: extend the rankings rows server-side with the display fields
   and the published rating, so order and denominators stay server-owned.
2. **Rating on v1 (S08).** Met for one asset by `/assets/{id}/evidence`. Open:
   whether a rating newer than the ranking may be shown beside it. The asset page
   dates the two separately.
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
