# Browser performance lab baseline (#537)

Status: **report-only baseline**, taken on 15 December. Budgets per route were proposed on 18 December from a fresh measured run: see [perf-budgets.md](perf-budgets.md). The owner approved them on 2026-12-18, and they fail CI on a breach.

- Tool: `test/perf-baseline.cjs`, using the shared browser harness (static server over a site build, `/api/*` stubs, every third-party request aborted).
- Inventory of third-party hosts per route: `test/fixtures/perf-hosts.json`.
- Measured on `main` @ `4f50091a`, built with `node scripts/build-site.mjs`. Build digest `6ba68ac3…c942ed3a`, 2,330 files, `research_entry` off.
- Taken 2026-12-15 15:39 UTC.

## Runner profile

| | |
|---|---|
| Browser | Chromium 158.0.8127.88, headless (Playwright 1.65.2) |
| Machine | Linux cloud container, 4 vCPU (Intel Xeon @ 2.30 GHz), 16 GB, Node 22.23.5 |
| Throttling | none (no CPU or network emulation) |
| Network | loopback static server; third-party hosts aborted |
| Runs | 5 per route × profile × state (120 samples) |
| Profiles | 1280×800 and 390×844, device scale 1 |
| States | `complete`: shipped fixtures; `unavailable`: every fixture and `/api/*` answers 503 |

The runner is not a phone and has no throttling, so these numbers show **relative** cost between routes and states on one machine. They do not describe what a visitor's device experiences.

## Measures

- **FCP / LCP:** first and largest contentful paint, from the page's own performance entries.
- **Ready:** the first frame after the `load` event in which no element is `aria-busy="true"`. It is a usability marker, not a paint.
- **TBT:** total blocking time after first paint: the sum over long tasks of the part beyond 50 ms. This is the lab stand-in for responsiveness.
- **CLS:** cumulative layout shift, largest session window (gap under 1 s, window under 5 s), with input-caused shifts excluded.
- **Sort:** one click on the first sortable index header, timed to two animation frames later.
- **Weight:** same-origin requests and transferred bytes (body plus headers). **Third-party bytes are not included.** The harness aborts those requests, so the hosts are listed by name instead.

Each cell shows the median, with the range over the five runs in brackets.

## Results

| Route | Profile | State | FCP ms | LCP ms | Ready ms | TBT ms | CLS | Sort ms | Requests | Script KiB | Style KiB | Total KiB | Third-party hosts asked for (aborted, not counted) |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| home | 1280px | complete | 212 (192–236) | 212 (192–236) | 92 (70–123) | 0 (0–0) | 0.000 (0.000–0.000) | – | 7 (7–7) | 11.9 (11.9–11.9) | 40.5 (40.5–40.5) | 98.6 (98.6–98.6) | fonts.googleapis.com |
| home | 1280px | unavailable | 180 (168–264) | 180 (168–264) | 80 (50–132) | 0 (0–0) | 0.000 (0.000–0.000) | – | 7 (7–7) | 11.9 (11.9–11.9) | 40.5 (40.5–40.5) | 98.6 (98.6–98.6) | fonts.googleapis.com |
| home | 390px | complete | 160 (152–184) | 160 (152–184) | 81 (73–94) | 0 (0–0) | 0.000 (0.000–0.000) | – | 7 (7–7) | 11.9 (11.9–11.9) | 40.5 (40.5–40.5) | 98.6 (98.6–98.6) | fonts.googleapis.com |
| home | 390px | unavailable | 180 (164–200) | 180 (164–200) | 59 (52–84) | 0 (0–0) | 0.000 (0.000–0.000) | – | 7 (7–7) | 11.9 (11.9–11.9) | 40.5 (40.5–40.5) | 98.6 (98.6–98.6) | fonts.googleapis.com |
| research-index | 1280px | complete | 80 (52–96) | 84 (72–104) | 101 (88–111) | 0 (0–0) | 0.463 (0.418–0.463) | 25.7 (8.9–25.8) | 24 (24–24) | 142.2 (142.2–142.2) | 69.6 (69.6–69.6) | 285.2 (285.2–285.2) | fonts.googleapis.com |
| research-index | 1280px | unavailable | 72 (48–88) | 72 (68–92) | 77 (71–89) | 0 (0–0) | 0.056 (0.011–0.056) | – | 21 (21–21) | 142.2 (142.2–142.2) | 69.6 (69.6–69.6) | 238.0 (238.0–238.0) | fonts.googleapis.com |
| research-index | 390px | complete | 68 (56–80) | 72 (68–80) | 95 (92–106) | 0 (0–0) | 0.433 (0.373–0.433) | 27.1 (7.3–27.5) | 24 (24–24) | 142.2 (142.2–142.2) | 69.6 (69.6–69.6) | 285.2 (285.2–285.2) | fonts.googleapis.com |
| research-index | 390px | unavailable | 60 (44–108) | 80 (60–108) | 87 (69–113) | 0 (0–0) | 0.060 (0.000–0.060) | – | 21 (21–21) | 142.2 (142.2–142.2) | 69.6 (69.6–69.6) | 238.0 (238.0–238.0) | fonts.googleapis.com |
| asset-detail | 1280px | complete | 68 (56–84) | 92 (84–108) | 96 (70–103) | 0 (0–0) | 0.335 (0.335–0.398) | – | 23 (23–23) | 143.7 (143.7–143.7) | 69.6 (69.6–69.6) | 292.3 (292.3–292.3) | fonts.googleapis.com |
| asset-detail | 1280px | unavailable | 80 (48–88) | 80 (60–88) | 70 (61–86) | 0 (0–0) | 0.090 (0.027–0.090) | – | 19 (19–19) | 143.7 (143.7–143.7) | 69.6 (69.6–69.6) | 237.3 (237.3–237.3) | fonts.googleapis.com |
| asset-detail | 390px | complete | 60 (48–76) | 80 (68–96) | 85 (62–102) | 0 (0–0) | 0.401 (0.401–0.536) | – | 23 (23–23) | 143.7 (143.7–143.7) | 69.6 (69.6–69.6) | 292.3 (292.3–292.3) | fonts.googleapis.com |
| asset-detail | 390px | unavailable | 72 (60–88) | 80 (60–88) | 76 (70–93) | 0 (0–0) | 0.224 (0.000–0.224) | – | 19 (19–19) | 143.7 (143.7–143.7) | 69.6 (69.6–69.6) | 237.3 (237.3–237.3) | fonts.googleapis.com |
| comparison | 1280px | complete | 56 (48–80) | 80 (72–92) | 97 (90–107) | 0 (0–0) | 0.514 (0.475–0.590) | – | 24 (24–24) | 125.0 (125.0–125.0) | 69.6 (69.6–69.6) | 285.2 (285.2–285.2) | fonts.googleapis.com |
| comparison | 1280px | unavailable | 84 (68–96) | 88 (68–108) | 86 (69–93) | 0 (0–0) | 0.058 (0.019–0.058) | – | 19 (19–19) | 125.0 (125.0–125.0) | 69.6 (69.6–69.6) | 218.6 (218.6–218.6) | fonts.googleapis.com |
| comparison | 390px | complete | 68 (52–76) | 72 (64–76) | 89 (72–108) | 0 (0–0) | 0.535 (0.515–0.577) | – | 24 (24–24) | 125.0 (125.0–125.0) | 69.6 (69.6–69.6) | 285.2 (285.2–285.2) | fonts.googleapis.com |
| comparison | 390px | unavailable | 48 (44–76) | 72 (64–76) | 66 (56–85) | 0 (0–0) | 0.056 (0.000–0.118) | – | 19 (19–19) | 125.0 (125.0–125.0) | 69.6 (69.6–69.6) | 218.6 (218.6–218.6) | fonts.googleapis.com |
| watchlist | 1280px | complete | 68 (40–80) | 72 (60–80) | 65 (49–80) | 0 (0–0) | 0.051 (0.000–0.051) | – | 14 (14–14) | 62.2 (62.2–62.2) | 69.6 (69.6–69.6) | 155.5 (155.5–155.5) | fonts.googleapis.com |
| watchlist | 1280px | unavailable | 76 (64–84) | 76 (64–84) | 70 (52–83) | 0 (0–0) | 0.022 (0.022–0.051) | – | 14 (14–14) | 62.2 (62.2–62.2) | 69.6 (69.6–69.6) | 155.5 (155.5–155.5) | fonts.googleapis.com |
| watchlist | 390px | complete | 48 (40–88) | 68 (64–88) | 70 (59–89) | 0 (0–0) | 0.072 (0.072–0.072) | – | 14 (14–14) | 62.2 (62.2–62.2) | 69.6 (69.6–69.6) | 155.5 (155.5–155.5) | fonts.googleapis.com |
| watchlist | 390px | unavailable | 56 (48–104) | 72 (56–104) | 66 (55–99) | 0 (0–0) | 0.072 (0.072–0.114) | – | 14 (14–14) | 62.2 (62.2–62.2) | 69.6 (69.6–69.6) | 155.5 (155.5–155.5) | fonts.googleapis.com |
| dashboard-home | 1280px | complete | 280 (236–312) | 368 (316–396) | 229 (204–259) | 0 (0–0) | 0.022 (0.022–0.022) | – | 35 (35–35) | 248.1 (248.1–248.1) | 71.0 (71.0–71.0) | 365.0 (365.0–365.0) | api.coingecko.com, api.llama.fi, cdn.jsdelivr.net, fonts.googleapis.com, unpkg.com (chart library) |
| dashboard-home | 1280px | unavailable | 264 (244–292) | 352 (324–372) | 227 (204–248) | 0 (0–0) | 0.022 (0.022–0.022) | – | 35 (35–35) | 248.1 (248.1–248.1) | 71.0 (71.0–71.0) | 365.0 (365.0–365.0) | api.coingecko.com, api.llama.fi, cdn.jsdelivr.net, fonts.googleapis.com, unpkg.com (chart library) |
| dashboard-home | 390px | complete | 196 (172–208) | 236 (228–252) | 175 (155–187) | 0 (0–0) | 0.145 (0.145–0.145) | – | 35 (35–35) | 248.1 (248.1–248.1) | 71.0 (71.0–71.0) | 365.0 (365.0–365.0) | api.coingecko.com, api.llama.fi, cdn.jsdelivr.net, fonts.googleapis.com, unpkg.com (chart library) |
| dashboard-home | 390px | unavailable | 204 (188–236) | 248 (232–280) | 187 (163–231) | 0 (0–0) | 0.145 (0.145–0.145) | – | 35 (35–35) | 248.1 (248.1–248.1) | 71.0 (71.0–71.0) | 365.0 (365.0–365.0) | api.coingecko.com, api.llama.fi, cdn.jsdelivr.net, fonts.googleapis.com, unpkg.com (chart library) |

## Chart draw (one chart with its table)

- Chart.js 4.4.1 line chart of 365 points, plus `DefiChartTable.attach` with the same 365 rows, at 1280×800.
- Timed from construction to two animation frames later.
- Result: median 68.1 ms (range 57.4–77.4 ms) over 5 runs.
- **Assembled page, not the dashboard.** When this was measured the site loaded Chart.js from jsDelivr, a host the harness aborts. Since #1731 the site serves the npm package's `chart.umd.js`, so `CHARTJS_FILE=assets/vendor/chart.js/4.4.1/chart.umd.js` gives the same file. The timing runs on a page assembled from `assets/js/state.js`, `assets/js/chart-table.js` and that file.
- Without `CHARTJS_FILE` the tool skips this timing and says so in the JSON (`chart_draw: null`).

Sorting a large table is measured separately by `test/data-table-a11y.cjs` (#535, PR #678): 1,000 and 5,000 rows.

## Findings

1. **Layout shift on the research pages with complete data.**
   - Index, asset detail and comparison score 0.33–0.54. The same pages with unavailable data score 0.06–0.22, and home, watchlist and dashboard home score at most 0.15.
   - A probe of the layout-shift sources (index and asset detail at 1280px) shows the cause.
     - The page first paints a short results region (73 px tall), so the footer sits inside the first screen.
     - When the data arrives, the region and the status strip grow. On the index, `#rs-strip` goes from 26 to 136 px and `#rs-filters` moves 408 px down. The footer is pushed out of view.
     - The asset page does the same with `#rg-panel`.
   - Reserving the results area's height before data arrives would remove most of this.
   - This is a finding for the research screens (#217, #218, #219). No change is made here.
   - **Fixed on 18 December** (DFS-20261218-S23): 0.40–0.58 → 0.02–0.09 with complete data. See [perf-budgets.md](perf-budgets.md#layout-shift-fix-before-and-after).
2. **Third-party hosts.**
   - Every measured route asks for `fonts.googleapis.com`.
   - The signed-out dashboard home also calls `api.coingecko.com` and `api.llama.fi` directly from the browser. When this was measured it loaded Chart.js from `cdn.jsdelivr.net` and the icon library from `unpkg.com`. Since #1731 both come from this site, so their bytes count in later measurements.
   - None of these bytes are in the totals above.
3. **The chart library is requested only by the dashboard home.** That is the one route in the list that draws a chart. No research route requests it.
4. **No long task.** No route had a task over 50 ms after first paint on this runner (TBT 0 in every sample). With no CPU throttling, that says little about slower devices.
5. **The degraded pages are not slower to become usable.** On every route, ready with unavailable data is within the complete-data range or below it, as #537's States section asks.

## Checks the tool enforces (exit 1)

- The chart library is requested only on routes that draw a chart.
- The third-party hosts each route asks for equal the list in `test/fixtures/perf-hosts.json`. A new host fails until it is listed, and a host no longer asked for fails until it is removed.
- **Regression fixture:** a deliberately injected third-party script on the index must be reported as an unlisted host.
- Every sample loads without a page error and records first paint, ready and weight.
- The built pages carry nothing from the tool. Measurement runs only through Playwright init scripts.

No check compares a timing with a number.

## Reproduce

```bash
node scripts/build-site.mjs
SITE_DIR=dist node test/perf-baseline.cjs
SITE_DIR=dist CHARTJS_FILE=/path/to/chart.umd.js node test/perf-baseline.cjs --runs 5 --json report.json --md table.md
```

`SITE_OUT` is joined onto the repository root by `scripts/build-site.mjs`, so a build outside the checkout needs moving afterwards.

## Not done (remaining #537 acceptance)

- [~] Runs on the CI and mobile profiles. A throttled mobile profile (Lighthouse's mobile preset) was added on 2026-12-18; see [perf-budgets.md](perf-budgets.md#throttled-mobile-profile-390px-slow4g-cpu4x). It runs in CI, report-only. No CI-runner record yet.
- [x] A CI step: the structural checks run in the CI browser job (#917).
- [x] Budgets per route and their tolerance, plus a heavy-script regression check against them: approved and enforced in CI on 2026-12-18 ([perf-budgets.md](perf-budgets.md)).
- [ ] Third-party bytes. They need a run with those hosts reachable, which this harness forbids by design.
- [ ] The inventory of scripts loaded on routes that do not use them. Today only the chart library is checked.
- [ ] Measuring real visitors stays an open question for the owner, and nothing here collects it.
