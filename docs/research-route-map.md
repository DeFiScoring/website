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
index item with `flag: research_entry`. It stays off until the owner decides
(S03 applies nav/config). `test/research-journey-a11y.cjs` exits 2 on a build
with the flag off, which is the expected result, not a failure.

## Live API versus what the pages expect

The public read API is served by `worker/handlers/v1/index.js` (`V1_ROUTES`).
Every response is the envelope `{ data, meta, status, links }`
(`worker/lib/read-envelope.js`). Live mode (`DEFI_RESEARCH_LIVE`, off) reads
it through `api-client.js` in `assets/js/research-live.js`, which
`research-source.js` loads on the first live call.

| Page need | Read in live mode | Not served, and what the page says |
|---|---|---|
| index rows | `/rankings/{cohort}/snapshots`, then every page of `/rankings/{cohort}?include=all`, joined with `/assets` as recorded for the snapshot. Search, class filter and sort run over the whole list | No rating in a ranking: cells say "Not in this list"; band and status filters and the severity sort are off. NFT collections are ranked by an indicative value, so that cohort is not offered |
| asset detail | `/assets/{id}`, `/assets/{id}/evidence`, `/assets/{id}/capitalization/history`, `/assets/{id}/corrections` | Timeline: only accepted corrections, labelled partial. No rating published: said so |
| evidence export | `/assets/{id}/evidence?snapshot=&format=json\|csv`, linked directly, so the server applies the licence register | none |
| rating permalink | `/assets/{id}/evidence?snapshot=` | Corrections and methodology changes behind the rating |
| compare, peers | none | "not served yet". Comparability must come from the server (#219) |
| changelog, licences | none | "not served yet" (#112, #195) |
| symbol search | `/resolve?ticker=` | none; several matches are listed, never guessed |

A list longer than 20 reads (10,000 ranked rows, 4,000 directory names) is
reported as unavailable (rows) or shown by identifier (names). Before a
universe of that size, the ranking needs server-side search and sort.
`test/research-live.mjs` and `test/research-live-a11y.cjs` run this against
the real handlers.

`assets/js/api-client.js` (#538) records the served routes as `ROUTES`
(kept equal to `V1_ROUTES` by `test/api-client.mjs`) and the proposed ones
as `PENDING`. A pending route answers `unserved` without a request, so a page
never reads a missing route as "this asset does not exist".

## Before live mode can be switched on

1. **Rating in the ranking read (S07/S08).** The index can show severity, band
   and rated coverage only when the ranking rows carry them.
2. **Compare and peers (#219).** Both need a server route with comparability
   flags. Until then those pages say "not served yet".
3. **Staleness limit.** The Worker sets no `staleAfterSeconds` for rankings, so
   the API never calls a snapshot stale and the page claims nothing.
4. **The switch itself** (`DEFI_RESEARCH_LIVE`, `research_entry`) is the owner's.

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
| search / breadcrumbs | #536 | not started; resolve route available |
