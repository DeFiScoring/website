# Research routes: access, states and data sources (S11, #216, #536, #538)

Taken from `origin/main` @ `2bef7707` on 2026-12-14. This map replaces the
page table in `docs/research-ui-handoff.md` (snapshot `727df06`, where every
page was still a candidate). Routes stay under `/research/` (#216): `/assets/`
is the static folder, and established routes are not renamed to match older
issue bodies.

## Pages

| Route | Owner | Access class | Scripts (data path) | Source today | States verified (browser) |
|---|---|---|---|---|---|
| `/research/` index (#217) | S11 | public, signed-out | research-index → research-source | fixture (demo) | loading, empty, stale, partial, unavailable, demo; 1280/390/200% (`research-index-a11y`) |
| `/research/asset/` detail (#218) | S11 | public | research-asset → research-source | fixture (demo) | tombstone, withheld, history; 1280/390/200% (`research-asset-a11y`) |
| `/research/compare/` (#219) | S11 | public | research-compare → research-source | fixture (demo); comparability computed by the fixture stand-in | class, model-version and date warnings; 1280/390/200% (`research-compare-a11y`) |
| `/research/dependencies/` (#518) | S13 | public, signed-out | dependency-explorer → api-client (`dependencies`, `sharedDependencies`) | none: both routes PENDING (S03), page says "not available yet" and keeps its form hidden | 17 states; 1280/390 (`dependency-explorer-a11y` against the library's answers) |
| `/research/rating/` (#220) | S11 | public | research-rating → research-source | fixture (demo) | superseded, corrected, choose (newest first, with each outcome), link and citation copied with full addresses; 1280/390/200% (`research-rating-a11y`) |
| `/research/changelog/` (#220) | S11 | public | research-changelog → research-source | fixture (demo) | covered by `research-rating-a11y` |
| export on asset/compare | S14 (signed-out export) | public | research-export | fixture licence register | `research-export-a11y` |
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

## Live mode and the served API

The public read API is served by `worker/handlers/v1/index.js` (`V1_ROUTES`).
Every response is the envelope `{ data, meta, status, links }`
(`worker/lib/read-envelope.js`). Live mode (`DEFI_RESEARCH_LIVE`, **off**)
reads it through `assets/js/research-live.js` and `api-client.js`, which
`research-source.js` loads only in that mode. The two modes never mix.

| Page need | Read from | Still missing, and what the page says |
|---|---|---|
| index rows | `/rankings/{cohort}?include=all`, every page of one snapshot; `/rankings/{cohort}/snapshots`; names from the rows, or from `/assets` as known when the snapshot was published; ratings from `/ratings` (#217) | An asset never rated says "Not scored". If the ratings cannot be read, the ranks stay, no rating is shown, the band and status filters and the severity sort are off, and the page says why. Search and sort run in the browser, and only once the whole snapshot is read. Over 5,000 rows is refused, not cut. An asset with no recorded name is shown by ticker or identifier. |
| index cohorts | `fungible`, `rwa`, `nft` | `nft` is ranked by an indicative value. The column, caption, notice and export columns say so, and none is called a capitalization. |
| which snapshot is current | the undated read | The current list can be set back to an earlier snapshot (#170). The page then names the later one and does not call it current. |
| asset detail | `/assets/{id}`, `/capitalization`, `/capitalization/history`, `/evidence` | The timeline comes from `/assets/{id}/timeline` (#218); new evidence is shown with each snapshot, not as an event. A dated view also reads the current rating, to say when a newer one is in force or when that could not be checked. Contributions are not published, so a worst-of rating names the dimensions whose severity equals it. |
| export on asset | `/assets/{id}/evidence?format=json` or `csv` | None. The server applies the licence register. |
| rating record | `/assets/{id}/evidence?snapshot=`, `/assets/{id}/corrections` | A "no such snapshot" answer names the published ones by date only, so that list shows no outcome. |
| peers, compare | `/assets/{id}/peers`, `/compare` (#219) | An asset with no recorded class, or no single sub-class, has no peer group. Peers are assets of the published ranking only. The verdict and its reasons are the server's. |
| changelog | `/methodology/changes` (#220) | Model versions, withdrawals and reissued ratings. Data-source, coverage and policy changes have no register yet, so none is listed. |

A refusal (401, 403, 429), an outage, a timeout, a cut connection and an
unreadable body are all "unavailable". "Not found" needs the API's own
`not_found` answer. Checked by `test/research-live.mjs` and, in Chromium at
320, 390, 768 and 1280px and 200% zoom, `test/research-live-a11y.cjs`.

`assets/js/api-client.js` (#538) records the served routes as `ROUTES`
(kept equal to `V1_ROUTES` by `test/api-client.mjs`) and the proposed ones
as `PENDING`. A pending route answers `unserved` without a request, so a page
never reads a missing route as "this asset does not exist".

## Decisions needed before live mode is turned on (owner / S07 / S08)

1. **Long lists (#217).** The index reads every row and rating, then filters
   and sorts in the browser. Server sort and filters are needed before a
   cohort passes 5,000 rows.
2. **Licence grants (#222, #195).** The register clears no source for the API
   channel, so every source value on the asset page is withheld.
3. **Classes and sub-classes (#110).** Compare and peers find no peers until
   they are recorded.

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
