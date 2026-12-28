# Navigation map and drill-down contract (#536)

How a reader moves between the public, portfolio and reviewer screens, and how
they get from a figure to its source. `test/nav.mjs` checks the inventory below
against the pages in the tree; `test/navigation-a11y.cjs` clicks through the
contract at 1280px and 390px.

Everything that leads into the research screens (sidebar group, header link,
subject search) is hidden while `research_entry` in `_config.yml` is `false`,
because those screens show demo data. Turning it on is the owner's decision.

## Areas

Five areas, each with screens that exist today. No area is a placeholder.

| Area | Screens | Issues |
|---|---|---|
| Research (public) | index, asset, comparison, rating record, changelog, dependencies | #110, #111, #112, #113; journey #216 |
| Portfolio and monitoring (account) | portfolio exposure, import, asset watchlists, threshold alerts, saved views | #116; journey #224 |
| Review (reviewer role; verify is public) | incident, report record, verify a report | #116; journey #225 |
| Wallet scoring and risk tools | the Wallet Scoring and Risk Tools sidebar groups | existing product, outside #110 to #118 |
| RWA research (curated) | the RWA Research sidebar group | #113 |

#114 (data plane), #115 (nodes) and #118 (validation) have no reader screens, so
they have no area. #117 (admin and governance) belongs to the admin console,
which #536 leaves out.

**Open: the reports' ten areas.** #536 asks for each proposed area that is not
adopted to be listed with a reason. The report that names them ("UI/UX and
Marketing Strategy", section 3) is not in this repository or in any issue, so
the list cannot be written from here. The owner can add the ten names to #536.
The rule that will apply is the one above: an area is adopted when it has a
screen that exists or is planned in #110 to #118.

## Route inventory

Admin pages are left out. "Not in the access map" means
[`access-classes.md`](access-classes.md) has no row for the route yet.

| Route | Layout | Access class (#223) | Subject | How a reader gets there |
|---|---|---|---|---|
| `/research/` | default | public | cohort of assets | section nav and breadcrumb of every research page; sidebar, Research (hidden until `research_entry`) |
| `/research/alerts/` | default | signed_in | alerts and quiet hours of the account | threshold rule page |
| `/research/alerts/rule/` | default | paid (from pro) | asset, watchlist or portfolio | watchlist item, asset page through a watchlist, portfolio |
| `/research/asset/` | default | public | asset | subject search, index row, comparison, watchlist, portfolio, incident |
| `/research/changelog/` | default | public | methodology | section nav of every research page; sidebar, Research (hidden until `research_entry`) |
| `/research/compare/` | default | public | assets (2 to 4) | index compare tray, asset page, section nav while two or more assets are picked |
| `/research/dependencies/` | default | public | any subject | none: its API routes are not served yet |
| `/research/portfolio/` | default | signed_in | portfolio | saved view, alert set on it |
| `/research/portfolio/import/` | default | signed_in | portfolio | its portfolio, the portfolios page (hidden until `portfolios_page`) |
| `/research/rating/` | default | public | asset rating | rating citation on the index, asset and comparison pages |
| `/research/review/incident/` | default | signed_in | incident | shared link only (no queue page, #232) |
| `/research/review/report/` | default | signed_in | report | shared link only (no report list or queue page, #234, #235) |
| `/research/review/verify/` | default | public | report | sidebar, Research (hidden until `research_entry`) |
| `/research/views/` | default | signed_in | saved view | sidebar, Research (hidden until `research_entry`) |
| `/research/watchlists/` | default | signed_in | asset list | sidebar, Research (hidden until `research_entry`) |
| `/dashboard/` | dashboard | not in the access map | wallet | sidebar, Wallet Scoring |
| `/dashboard/alerts/` | dashboard | not in the access map | wallet | sidebar, Wallet Scoring |
| `/dashboard/approvals/` | dashboard | not in the access map | wallet | sidebar, Risk Tools |
| `/dashboard/audit-toolkit/` | dashboard | not in the access map | RWA issuer | sidebar, RWA Research |
| `/dashboard/audits/` | dashboard | not in the access map | protocol | sidebar, Reference |
| `/dashboard/client-reports/` | dashboard | not in the access map | report | the Reports page (hidden until `client_books`) |
| `/dashboard/custody-por/` | dashboard | not in the access map | RWA issuer | sidebar, RWA Research |
| `/dashboard/dossiers/` | dashboard | not in the access map | dossier | sidebar, Preview (hidden until `pro_shell`) |
| `/dashboard/exports/` | dashboard | not in the access map | report | none yet: waits for `REPORT_RECORDS_ENABLED` (#234) |
| `/dashboard/flows/` | dashboard | not in the access map | wallet | sidebar, Preview (hidden until `pro_shell`) |
| `/dashboard/inbox/` | dashboard | not in the access map | alert | sidebar, Preview (hidden until `pro_shell`) |
| `/dashboard/issuer-due-diligence/` | dashboard | not in the access map | RWA issuer | sidebar, RWA Research |
| `/dashboard/legal-compliance/` | dashboard | not in the access map | RWA issuer | sidebar, RWA Research |
| `/dashboard/liquidity-redemption/` | dashboard | not in the access map | RWA issuer | sidebar, RWA Research |
| `/dashboard/oracle-integrity/` | dashboard | not in the access map | RWA issuer | sidebar, RWA Research |
| `/dashboard/portfolio-rwa-exposure/` | dashboard | not in the access map | wallet | sidebar, RWA Research |
| `/dashboard/portfolio/` | dashboard | not in the access map | wallet | sidebar, Wallet Scoring |
| `/dashboard/portfolios/` | dashboard | not in the access map | portfolio | sidebar, Wallet Scoring (hidden until `portfolios_page`) |
| `/dashboard/report-issue/` | dashboard | not in the access map | none | sidebar, Account |
| `/dashboard/report-periods/` | dashboard | not in the access map | report | the Reports page (itself hidden until `pro_reports`) |
| `/dashboard/reports/` | dashboard | not in the access map | report | sidebar, Wallet Scoring (hidden until `pro_reports`) |
| `/dashboard/research-assistant/` | dashboard | not in the access map | portfolio | sidebar, Risk Tools; Risk Profiler, AI Risk Advisor and the portfolio exposure page (all hidden until `research_assistant`) |
| `/dashboard/risk-chatbot/` | dashboard | not in the access map | wallet | sidebar, Risk Tools |
| `/dashboard/risk-profiler/` | dashboard | not in the access map | wallet | sidebar, Risk Tools |
| `/dashboard/rwa-asset-score/` | dashboard | not in the access map | RWA issuer | sidebar, RWA Research |
| `/dashboard/rwa-chatbot/` | dashboard | not in the access map | RWA issuer | sidebar, RWA Research |
| `/dashboard/scanner/` | dashboard | not in the access map | wallet | sidebar, Risk Tools |
| `/dashboard/score/` | dashboard | not in the access map | wallet | sidebar, Wallet Scoring; for any address (`?wallet=0x…`, no sign-in): home page, wallet dialog, badge, shared card, subject search, Watched Wallets |
| `/dashboard/settings/` | dashboard | not in the access map | account | sidebar, Account |
| `/dashboard/states-gallery/` | none | not in the access map | none | none: design review page, noindex |
| `/dashboard/analysis/` | dashboard | not in the access map | portfolio | sidebar, Risk Tools; **Analyze** on Portfolios, Portfolio, Inbox, Flows and Reports (hidden until `analysis_studio`) |
| `/dashboard/stress-lab/` | dashboard | not in the access map | portfolio | sidebar, Risk Tools; portfolios page (both hidden until `stress_lab`) |
| `/dashboard/usage/` | dashboard | not in the access map | account | sidebar, Preview (hidden until `pro_shell`) |
| `/dashboard/watchlist/` | dashboard | not in the access map | wallet | sidebar, Wallet Scoring |
| `/dashboard/workspace/` | dashboard | not in the access map | account | sidebar, Preview (hidden until `pro_shell`) |
| `/dashboard/yield-risk-adjusted/` | dashboard | not in the access map | RWA issuer | sidebar, RWA Research |

Open gaps: the incident and report pages wait for a list or queue page to link
from, the portfolios page does not link to a portfolio's exposure yet, and
nothing links to the dependency explorer until its routes are served. Each is
listed with its reason in the `UNLINKED` register in `test/nav.mjs`.

Opened without a subject, these pages name only a way on that exists:

| Page | What it says without a subject |
|---|---|
| `portfolio/`, `portfolio/import/` | `portfolios_page` off: portfolios are not available yet, and a link to the asset index. On: no portfolio chosen, and a link to "Your portfolios" (`/dashboard/portfolios/`). |
| `alerts/rule/` | nothing is chosen to watch. Asset watchlists served: open one, with a link to them. Not served yet (404): that they are not available yet, and a link to the asset index. |
| `review/incident/`, `review/report/` | that the page opens from a link to one incident or report. No queue or notification is named, because none sends that link yet. |

## Section nav

One row under the breadcrumb on every research page (`_includes/research-nav.html`).
The page the reader is on is text, marked `aria-current`, so pressing it cannot
drop their filters.

| Page | Shown |
|---|---|
| `/research/` | always; opens with the filters and date the breadcrumb's Research link uses |
| `/research/changelog/` | always |
| `/research/compare/` | on the comparison itself; elsewhere only while two or more assets are picked on the index, as "Compare (2)", at the date of the page the reader is on |

Only pages with data to show today are listed. Asset watchlists, Saved views and
Verify a report join when their switches are turned on in the Worker
(`ACCOUNT_RISK_API_ENABLED`, `SAVED_VIEWS_API_ENABLED`, `REPORT_RECORDS_ENABLED`).
A page that needs a subject is never listed; the comparison is there only while
its subjects are picked.

## Drill-down contract

Levels: **summary → dimension or metric → evidence item → source.**

1. Every summary figure for a catalogued asset (an index row, a concentration
   row by underlying asset, an incident's subject) links to that asset's page.
2. On the asset page, each dimension links to the evidence items behind it, on
   the same page.
3. Each evidence item links to its source notes.
4. The date goes with the reader: a page opened from a dated page opens at that
   date, through `?as_of=`. A rating record names a snapshot instead, and its
   breadcrumb and links use that snapshot's date.
5. The breadcrumb's Research link and the section nav's Asset index link bring
   back the index with the filters the reader left and the date of the page they
   are on.
6. A withheld or missing figure says why at the same place. It never links to
   evidence that is not there.

Exception to 4: a retired asset links to its successor without a date, because
the successor may not have existed on that date.

Filters are part of the index URL. Between pages they are remembered for the
browser tab only (`sessionStorage`, key `defi.research.index`), so they are not
repeated in every asset URL. Only the index writes that key. Portfolio,
watchlist, alert and review pages store nothing. A deep link opened in a new tab
has no filters to restore, and its breadcrumb opens the default index.

### Steps, measured on the fixtures (2026-12-23)

A step is one click. Counted by `test/navigation-a11y.cjs` at both widths.

| From | Path | Steps |
|---|---|---|
| Asset: a rated row on the index | asset page → evidence item → source notes | 3 |
| Portfolio: a concentration figure by underlying asset | asset page → evidence item → source notes | 3 |
| Incident: the subject | asset page → evidence item → source notes | 3 |

Before this change the portfolio figure had no link to the asset, so its source
could not be reached from there. The portfolio and incident fixtures use short
made-up asset ids; the test swaps in a demo asset id so the last two steps have a
page to open. Concentration by issuer, bridge or chain has no subject page to
link to and stops at its routes. No target is set yet: that follows the baseline.

## Subject search

One field in both layouts, `_includes/subject-search.html` and
`assets/js/subject-search.js`. It reads `GET /api/v1/resolve`,
`/api/v1/assets`, `/api/v1/assets/{id}`, `/api/v1/entities/{id}` and
`/api/v1/ratings` through `api-client.js`. While the screens are on demo data it
answers from `assets/js/subject-search-demo-data.js` (generated), and says so.

`/research/` leaves the bar out (`subject_search: false` in its front matter): it
has a search field of its own, and two on one page are hard to tell apart. Up to
600px the bar is one row, with the label shown inside the field; the label and
the hint are still read out by a screen reader.

| State | What the reader sees |
|---|---|
| Empty query | "Type a name, ticker, identifier or address first." |
| Loading | "Searching…" |
| One match | "1 match." and the result as a link. It is not opened. |
| Shared ticker | "2 assets use the ticker KEL. Choose the one you mean." and all of them |
| Retired | the retired asset, its date and reason, and a link to its successor |
| Not found | "Nothing in the directory matches …", and that the directory is not every asset |
| Address | the asset, with the chains that use the address, and the address as a wallet. Every EVM chain in the directory is searched. |
| Unavailable | "The directory could not be searched. This does not mean the subject is missing." |

Every result shows its type and identifier. An asset also shows its rating, on
the date of the page or the newest one:

| Rating line | When |
|---|---|
| "18/100 risk severity · Low risk · as of 2026-12-01" | a rating is published |
| "Not scored · as of 2026-12-01" | withheld or partly assessed; never a number |
| "No rating published" | the whole list was read and has no row for this asset |
| "The rating could not be read" | the read failed, or the list has more pages |

The status line is announced. Enter searches, the arrow keys move through
results, and Escape clears them. The last search is kept in the address as
`?find=`, so a reload and Back from a result show it again; Escape takes it out.
It is written in place, without a new history entry, and the pages' own links do
not carry it.

### What the API cannot do yet (#157)

- Protocols: found by exact name. No route reads a `prt_…` id, so the result has
  no details and no page.
- Issuers: found by `ent_…` id or by exact name, not by part of a name.
- `/assets?q=` matches part of the ticker or display name, not legal names,
  former names or retired assets. A dedicated search index would cover this;
  #536 says to record the need, not to build it.

## The long documents

`/methodology/`, `/api/`, `/api/migration/` and the three policy pages under
`/methodology/` have `toc: true` in their front matter. The build
(`scripts/build-site.mjs`) then lists their `##` and `###` headings:

- from 1100px in a rail beside the text;
- below that in a closed "On this page" under the title, with a "Contents" bar
  at the bottom edge once the reader is past the first screen.

`assets/js/reading.js` marks the section being read. `crumb` names the page in
the breadcrumb and `crumb_parent` the document above it. The header marks
Methodology on `/methodology/` and on every page under it.
