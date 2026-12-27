# Browser performance budgets (#537)

Status: **approved and enforced** since 2026-12-18. The budgets below are in `test/fixtures/perf-budgets.json` with `"status": "approved"`. `test/perf-baseline.cjs` runs in the CI browser job (step "Performance budgets and structure"), and a breach on any route fails that job.

**Approval record**

- Approved by the repository owner on 2026-12-18, by instruction in session DFS-20261218-S23. The budgets were proposed in PR #1005.
- Checked before enforcing, on `main` @ `6aa93c70` (80 commits after the budgets were measured): three runs, every route within budget (40/40), and weight at 95.2% of budget in every cell, meaning nothing had grown since measurement.
- CI's own build on PR #1005 (Jekyll output, GitHub runner) was within budget on every route.

Two checks are enforced whatever the status:

- Every measured route × profile × state has a budget, so a new route or profile cannot go unbudgeted.
- **Regression fixture:** a 160 KiB same-origin script injected into the research index must breach the index's script and total weight budgets. This tests the evaluator itself on every run.

Session DFS-20261218-S23 checked the enforced path by hand: with `"approved"` and one budget lowered below its measured value, the run failed on exactly that route (39/40).

## What is budgeted, and why each rule

| Measure | Budget rule | Why |
|---|---|---|
| Same-origin requests | max over the measured runs + 2 | Deterministic for a given build. |
| Script, style and total bytes | max over the measured runs × 1.05, rounded up to a whole KiB | Deterministic for a given build, so any growth is real. Between 15 and 18 December, before any budget existed, asset-detail script grew 18% (143.7 → 170.0 KiB), comparison script 24% and watchlist script 35%, and nobody was told. |
| Cumulative layout shift | 0.1 when the measured max is at most 0.1; otherwise the measured max × 1.2, rounded up to 0.01 | 0.1 is the Web Vitals "good" threshold. A cell already above it keeps headroom, and is listed below as a finding instead of being hidden. |
| FCP / LCP / TBT | 1800 / 2500 / 200 ms on every cell | The Web Vitals "good" thresholds. These are **not** derived from this runner. Its timings come from an unthrottled 4-vCPU container on loopback, and say little about a visitor's phone. The measured medians are 40–320 ms, far below these thresholds, so these budgets catch only gross regressions. |

Third-party bytes are not budgeted. The harness aborts those requests by design, and `test/fixtures/perf-hosts.json` keeps their host list exact instead.

## Measurement

- Tool: `test/perf-baseline.cjs --runs 5`, with the same harness, routes, profiles (1280×800 and 390×844) and states (complete, unavailable) as the baseline.
- Runner: Chromium 158.0.8127.88 headless (Playwright 1.65.2), Linux cloud container, no throttling.
- Build: `node scripts/build-site.mjs` on `main` @ `6e55342e` plus this change, `research_entry` off, site digest `2fc3e595…`.
- Taken 2026-12-18. The "before" run used the same build without this change.

### Layout shift fix: before and after

Finding 1 of the baseline had three causes:

1. Each research page first painted a short loading region (73 px), so the footer sat on the first screen. Arriving data then pushed it out of view.
2. On the index, the demo and coverage banners, the status strip and the populated filter selects were inserted above the filters and results.
3. The asset page cleared `aria-busy` before its peers request finished, so the body collapsed to its loading block and then filled again.

A further defect turned up along the way. `.rs-strip { display: grid }` overrode the `hidden` attribute, so a **hidden, empty status strip drew a bordered box** while loading and in the unavailable state.

The changes are:

- `.rs-page` reserves one screen.
- `[hidden]` wins inside `.rs-page`.
- The asset body reserves one screen while busy, and stays busy until its content is written.
- The index filter form appears with the first answer. Its Cohort and Snapshot options come from that answer, and it appears for an outage too. (Since 26 December it stays hidden when the list of cohorts itself could not be read: there is nothing to choose from.)

Median CLS over five runs, with the range in brackets; LCP and ready in ms:

| Route | Profile | State | CLS before | CLS after | LCP before | LCP after | Ready before | Ready after |
|---|---|---|---|---|---|---|---|---|
| research-index | 1280px | complete | 0.463 (0.418–0.463) | 0.038 (0.038–0.038) | 76 (64–88) | 60 (60–76) | 105 (93–161) | 98 (78–105) |
| research-index | 1280px | unavailable | 0.011 (0.011–0.056) | 0.013 (0.013–0.013) | 76 (60–84) | 64 (60–80) | 69 (66–76) | 68 (55–74) |
| research-index | 390px | complete | 0.433 (0.373–0.433) | 0.076 (0.076–0.076) | 68 (60–76) | 60 (48–68) | 97 (93–107) | 93 (87–95) |
| research-index | 390px | unavailable | 0.000 (0.000–0.060) | 0.000 (0.000–0.085) | 72 (64–80) | 60 (44–64) | 72 (63–75) | 64 (53–77) |
| asset-detail | 1280px | complete | 0.398 (0.335–0.398) | 0.051 (0.000–0.051) | 68 (60–88) | 136 (124–144) | 69 (61–96) | 105 (90–112) |
| asset-detail | 1280px | unavailable | 0.090 (0.027–0.090) | 0.057 (0.000–0.057) | 72 (64–80) | 84 (80–100) | 70 (66–71) | 65 (64–82) |
| asset-detail | 390px | complete | 0.536 (0.437–0.536) | 0.091 (0.000–0.091) | 64 (48–72) | 108 (100–124) | 77 (68–83) | 98 (88–109) |
| asset-detail | 390px | unavailable | 0.200 (0.129–0.224) | 0.111 (0.111–0.111) | 64 (52–76) | 84 (68–92) | 65 (54–83) | 70 (59–73) |
| comparison | 1280px | complete | 0.514 (0.475–0.590) | 0.035 (0.014–0.035) | 80 (72–84) | 76 (64–76) | 86 (76–115) | 90 (79–94) |
| comparison | 1280px | unavailable | 0.058 (0.019–0.058) | 0.000 (0.000–0.000) | 76 (60–88) | 68 (56–80) | 71 (56–96) | 64 (60–70) |
| comparison | 390px | complete | 0.577 (0.534–0.577) | 0.022 (0.022–0.060) | 60 (56–68) | 68 (52–72) | 87 (71–92) | 79 (76–101) |
| comparison | 390px | unavailable | 0.056 (0.056–0.138) | 0.000 (0.000–0.000) | 64 (56–96) | 64 (52–68) | 64 (59–72) | 64 (58–76) |
| watchlist | 1280px | complete | 0.051 (0.022–0.051) | 0.000 (0.000–0.000) | 64 (60–72) | 68 (52–72) | 62 (54–71) | 59 (45–65) |
| watchlist | 1280px | unavailable | 0.022 (0.022–0.056) | 0.000 (0.000–0.000) | 68 (56–76) | 72 (56–76) | 60 (50–62) | 66 (54–71) |
| watchlist | 390px | complete | 0.072 (0.000–0.114) | 0.000 (0.000–0.000) | 60 (52–64) | 60 (56–64) | 60 (44–63) | 64 (53–73) |
| watchlist | 390px | unavailable | 0.072 (0.000–0.072) | 0.000 (0.000–0.000) | 60 (56–64) | 56 (48–72) | 52 (49–61) | 67 (59–68) |
LCP and ready on the asset page went **up** (1280px: LCP 68 → 136 ms, ready 69 → 105 ms). This corrects the measurement; the page did not get slower:

- Before, the body dropped `aria-busy` while its peers request was still pending, so "ready" fired before the content was written.
- With the footer below the fold, the largest paint is now the page's content and no longer the footer.

The watchlist, which also uses `.rs-page`, dropped to 0.000 in every cell. Home and dashboard home are unchanged. Weight on the changed routes rose by 0.7–0.9 KiB (the CSS and script lines in this change).

### Budgets set from the "after" run

Each cell shows the measured max, then the budget. Bytes are in KiB.

| Route | Profile | State | Requests | Script KiB | Style KiB | Total KiB | CLS |
|---|---|---|---|---|---|---|---|
| home | 1280px | complete | 7 → 9 | 11.9 → 13 | 40.4 → 43 | 98.3 → 104 | 0.000 → 0.1 |
| home | 1280px | unavailable | 7 → 9 | 11.9 → 13 | 40.4 → 43 | 98.3 → 104 | 0.000 → 0.1 |
| home | 390px | complete | 7 → 9 | 11.9 → 13 | 40.4 → 43 | 98.3 → 104 | 0.000 → 0.1 |
| home | 390px | unavailable | 7 → 9 | 11.9 → 13 | 40.4 → 43 | 98.3 → 104 | 0.000 → 0.1 |
| research-index | 1280px | complete | 24 → 26 | 150.5 → 159 | 73.6 → 78 | 297.4 → 313 | 0.038 → 0.1 |
| research-index | 1280px | unavailable | 21 → 23 | 150.5 → 159 | 73.6 → 78 | 250.2 → 263 | 0.013 → 0.1 |
| research-index | 390px | complete | 24 → 26 | 150.5 → 159 | 73.6 → 78 | 297.4 → 313 | 0.076 → 0.1 |
| research-index | 390px | unavailable | 21 → 23 | 150.5 → 159 | 73.6 → 78 | 250.2 → 263 | 0.085 → 0.1 |
| asset-detail | 1280px | complete | 24 → 26 | 170.2 → 179 | 73.6 → 78 | 322.7 → 339 | 0.051 → 0.1 |
| asset-detail | 1280px | unavailable | 20 → 22 | 170.2 → 179 | 73.6 → 78 | 267.7 → 282 | 0.057 → 0.1 |
| asset-detail | 390px | complete | 24 → 26 | 170.2 → 179 | 73.6 → 78 | 322.7 → 339 | 0.091 → 0.1 |
| asset-detail | 390px | unavailable | 20 → 22 | 170.2 → 179 | 73.6 → 78 | 267.7 → 282 | 0.111 → 0.14 |
| comparison | 1280px | complete | 25 → 27 | 154.8 → 163 | 73.6 → 78 | 318.9 → 335 | 0.035 → 0.1 |
| comparison | 1280px | unavailable | 20 → 22 | 154.8 → 163 | 73.6 → 78 | 252.3 → 265 | 0.000 → 0.1 |
| comparison | 390px | complete | 25 → 27 | 154.8 → 163 | 73.6 → 78 | 318.9 → 335 | 0.060 → 0.1 |
| comparison | 390px | unavailable | 20 → 22 | 154.8 → 163 | 73.6 → 78 | 252.3 → 265 | 0.000 → 0.1 |
| watchlist | 1280px | complete | 15 → 17 | 84.3 → 89 | 73.6 → 78 | 181.5 → 191 | 0.000 → 0.1 |
| watchlist | 1280px | unavailable | 15 → 17 | 84.3 → 89 | 73.6 → 78 | 181.5 → 191 | 0.000 → 0.1 |
| watchlist | 390px | complete | 15 → 17 | 84.3 → 89 | 73.6 → 78 | 181.5 → 191 | 0.000 → 0.1 |
| watchlist | 390px | unavailable | 15 → 17 | 84.3 → 89 | 73.6 → 78 | 181.5 → 191 | 0.000 → 0.1 |
| dashboard-home | 1280px | complete | 35 → 37 | 256.2 → 269 | 70.7 → 75 | 372.5 → 392 | 0.022 → 0.1 |
| dashboard-home | 1280px | unavailable | 35 → 37 | 256.2 → 269 | 70.7 → 75 | 372.5 → 392 | 0.022 → 0.1 |
| dashboard-home | 390px | complete | 35 → 37 | 256.2 → 269 | 70.7 → 75 | 372.5 → 392 | 0.145 → 0.18 |
| dashboard-home | 390px | unavailable | 35 → 37 | 256.2 → 269 | 70.7 → 75 | 372.5 → 392 | 0.145 → 0.18 |
## Findings left above the layout-shift threshold

1. **Dashboard home at 390px: 0.145** (complete and unavailable), unchanged from the 15 December baseline. Its budget is 0.18. The dashboard is outside the research pages this change touches; the source probe is the next step.
2. **Asset detail, unavailable, at 390px: 0.111**, down from 0.200 and with a budget of 0.14. The remaining shift is the unavailable block replacing the loading block above the registry record panel. (0.000 since 26 December, see below.)
3. The residual 0.04–0.09 on the research pages with complete data is the demo and coverage banners inserted above the results. That content depends on the data, so it cannot be reserved before the answer. (Since 26 December the index and the asset page are at 0.000, see below.)

## Throttled mobile profile (390px-slow4g-cpu4x)

Added 2026-12-18. The two profiles above run unthrottled, so their timings say little about a phone. This profile is Lighthouse's mobile preset, applied over the Chrome DevTools Protocol before navigation:

- 390×844 viewport;
- "Slow 4G" packet-level network: 562.5 ms request latency, 1474.56 kbps down, 675 kbps up;
- 4× CPU slowdown.

Throttling changes timings, not bytes. Weight and request counts in this profile are byte-identical to 390px, and are budgeted the same way. Its timing budgets are its own, set from the measured max × 1.25 (rounded up to 100 ms) for FCP, LCP and ready, and max(200 ms, measured max × 1.5) for TBT.

**Report-only for now.** The profile is listed in `proposed_profiles` in the budget file, so its breaches print `WARN` and do not fail CI. The timings come from one 4-vCPU container, and a 4× slowdown of a slower CI runner is slower still. The owner can enforce it, by removing that entry, once CI logs show how it runs there.

**First CI record:** on PR #1055 (head `5a81747a`), the GitHub runner measured all 36 samples, with this profile included, and printed no `WARN`. Every throttled cell was within its proposed budget there. That is one run on one runner.

Fixing the measurement: under throttling, late requests finished after the harness had stopped counting, and the research index showed 22 requests instead of 24. The tool now counts every same-origin request when it starts and when it settles, waits for all of them, and awaits each size read. A new structural check fails if any request is left unsettled. The unthrottled counts did not change.

Measured on `main` @ `8eb12c59`, five runs, Chromium 158 headless, 4-vCPU container. Median in ms, with the range in brackets:

| Route | State | FCP | LCP | Ready | TBT | CLS | Budget FCP / LCP / ready / TBT |
|---|---|---|---|---|---|---|---|
| home | complete | 1776 (1712–1824) | 1776 (1712–1824) | 1686 (1641–1825) | 0 (0–0) | 0.000 | 2300 / 2300 / 2300 / 200 |
| home | unavailable | 1816 (1720–1916) | 1816 (1720–1916) | 1731 (1665–1914) | 0 (0–0) | 0.000 | 2400 / 2400 / 2400 / 200 |
| research-index | complete | 1736 (1716–1752) | 1772 (1752–1784) | 4182 (4162–4310) | 91 (78–204) | 0.076 | 2200 / 2300 / 5400 / 350 |
| research-index | unavailable | 1752 (1720–1764) | 1784 (1756–1816) | 2919 (2912–2951) | 0 (0–0) | 0.085 | 2300 / 2300 / 3700 / 200 |
| asset-detail | complete | 1724 (1716–1772) | 6332 (6284–6668) | 6293 (6253–6634) | 24 (18–301) | 0.091 | 2300 / 8400 / 8300 / 500 |
| asset-detail | unavailable | 1748 (1716–1780) | 3124 (3088–3204) | 3092 (3068–3164) | 0 (0–0) | 0.111 | 2300 / 4100 / 4000 / 200 |
| comparison | complete | 1744 (1712–1760) | 1760 (1740–1804) | 4655 (4639–4708) | 1 (0–29) | 0.017 | 2200 / 2300 / 5900 / 200 |
| comparison | unavailable | 1760 (1708–1808) | 1772 (1740–1808) | 2915 (2898–2951) | 0 (0–0) | 0.000 | 2300 / 2300 / 3700 / 200 |
| watchlist | complete | 1752 (1728–1872) | 1760 (1748–1916) | 2294 (2285–2445) | 0 (0–0) | 0.000 | 2400 / 2400 / 3100 / 200 |
| watchlist | unavailable | 1724 (1716–1752) | 1752 (1744–1788) | 2301 (2285–2304) | 0 (0–0) | 0.000 | 2200 / 2300 / 2900 / 200 |
| dashboard-home | complete | 1784 (1748–1816) | 4464 (4444–4496) | 4434 (4417–4465) | 0 (0–8) | 0.026 | 2300 / 5700 / 5600 / 200 |
| dashboard-home | unavailable | 1796 (1744–1820) | 4480 (4456–4492) | 4445 (4428–4465) | 0 (0–2) | 0.026 | 2300 / 5700 / 5600 / 200 |

**Findings** (lab numbers on an emulated phone, not field data):

1. **Asset detail was the slowest research page on a phone: LCP 6.3 s with complete data**, "poor" by Web Vitals (above 4 s). With unavailable data it was 3.1 s. **Fixed on 2026-12-18: LCP 3.86 s** (median of five runs, range 3.86–3.88 s), "needs improvement". The waterfall showed two causes:
   - the body was written only after the Peers section, whose requests took about 2.5 s after the asset answer;
   - Peers fetched the same rankings file twice in a row (once per page), after the peer groups and manifest, one after another.

   The page is now written when the asset answer arrives, with Peers busy in place until they land. A failure there shows as "unavailable" in that section only. Peers fetch the peer groups and the rankings at once, and read the rankings file once per lookup (a memo scoped to one call, so a later failure is still reported). "Ready", which includes Peers, went 6.29 → 5.09 s. Requests 25 → 24. Layout shift is unchanged at 0.091.

   About 3 s still passed before the asset request started: the page's 12 deferred scripts downloaded over the slow network first, and the request is made by the last of them. **Fixed on 2026-12-20: LCP 3.84 → 3.25 s** (A/B against `main` @ `22892167`, five runs each, same container; range 3.18–3.31 s). Two changes:
   - `assets/js/research-asset-preload.js` (1.5 KB, `async`, first on the page) adds `<link rel="preload" as="fetch">` hints for the asset record, the manifest and the peer groups as soon as it arrives. `research-source.js` still makes its own requests, and the browser answers them from the preloaded responses. The asset record now lands at about 2.1 s instead of 3.8 s. The hints are added in fixture mode only, for a well-formed `?id=`.
   - Deferred scripts run in order, so `research-asset.js` could run only after every script above it had arrived. `access-state.js` and `asset-watchlist.js` (31 KB) are used only when the Watch control is opened, so they now load after it. `watch-action.js` waits for `DOMContentLoaded` before it uses them, in case the control is opened first.

   Ready (with Peers) 5.09 → 3.88 s, median of three. FCP is unchanged (2.55–2.65 s for both builds that day). Giving the trailing scripts `fetchpriority="low"` gained nothing measurable, so it is not used. The page now waits on its render-critical scripts (about 120 KB uncompressed) and CSS; reducing those is the remaining step.
2. **Dashboard home: LCP 4.5 s**, whatever the data state, also "poor". **Fixed on 2026-12-22: 4.7 → 3.1 s** ("needs improvement"; A/B on one container, five runs each: 3.06–3.09 s, against 4.70–4.73 s with the script from `main` @ `f5479804`). The element is the first-run onboarding dialog's text, so this was a new visitor's cost: a returning visitor's largest paint is the first paint (2.8 s that day). `onboarding.js` had arrived by about 3.0 s but waited for `DOMContentLoaded`, which waits for every deferred script on the page. Step 1 needs only `auth.js`, so it now opens as soon as the sign-in state is known. Connect, Continue and resuming at a later step still wait for the other scripts. The lab answers `/api/auth/me` at once; a real phone adds that round trip, before and after the change. "Ready" is unchanged (4.7 s): it waits for the dashboard's own scripts.
3. **First paint is about 1.75 s everywhere**, just under the 1.8 s "good" FCP threshold. That is mostly the slow-4G round trips for the HTML and render-blocking CSS.
4. **The research index and comparison become usable at 4.2–4.7 s**, against 2.9 s when the data is unavailable. The difference is the fixture requests.
5. **CPU is not the bottleneck.** Blocking time stays under 100 ms in median at 4× slowdown; the worst single run was 301 ms on asset detail. The cost is in request chains.

## Budget changes

Each rise is also recorded in the `changes` list of `test/fixtures/perf-budgets.json`.

| Date | Cells | Change | Reason |
|---|---|---|---|
| 2026-12-18 | asset-detail, every profile and state | script 179 → 195 KiB, total 339/282 → 355/297 KiB (complete/unavailable), requests +1 | #994 (S15, #538) added the shared browser API client `api-client.js` (14.3 KiB) to the asset page; the registry panel reads through `DefiApi` instead of a direct `fetch`. It merged after enforcement but its checks ran before, so `main` measured 189,286 script bytes against 183,296. Same rule: measured max × 1.05. |
| 2026-12-18 | asset-detail, 390px-slow4g-cpu4x, complete | LCP 8.4 → 4.9 s, ready 8.3 → 6.4 s (lowered) | Peers no longer block the page (finding 1 under the throttled profile). Same rule (max × 1.25), so a slide back toward 6.3 s is reported. |
| 2026-12-18 | research-index: complete total at 1280px and 390px; script and totals at 390px-slow4g-cpu4x | total 313 → 338 KiB (complete); throttled cells brought level | #934 (S11, #222) added `research-export.js` (CSV and JSON download) to the index. It raised the index's script and unavailable-state budgets but not the complete-state total, which grows by the same script, and #1055 added the throttled cells at the same time with the old weight. `main` measured 329,044 total bytes against 320,512. Same rule: measured × 1.05. |
| 2026-12-20 | asset-detail: script bytes, every profile and state; unavailable requests and total; 390px-slow4g-cpu4x complete LCP and ready | script 195 → 205 KiB; unavailable requests 23 → 27, total 297 → 315 KiB; LCP 4.9 → 4.1 s and ready 6.4 → 5.0 s (lowered) | The preload script (1.5 KB) and the reordered scripts above (finding 1). With unavailable data the three hints fail with the rest: 25 requests, 306,825 bytes. Same rules: requests max + 2, bytes × 1.05, throttled timings max × 1.25. |
| 2026-12-22 | dashboard-home, 390px-slow4g-cpu4x, both states | LCP 5.7 → 3.9 s (lowered) | The onboarding dialog no longer waits for every script (finding 2 under the throttled profile). Same rule: max × 1.25. |
| 2026-12-25 | dashboard-home: style bytes, every profile and state | style 83 → 89 KiB | The styles of the shared message box, of tables that become cards, of the alert rules' switch and of the phone order of Home (6.1 KB). Measured 88,533 style bytes. The total stays at 392 KiB (395,978 bytes measured), because the scripts of the protocol score pill and of the AI contract review (20.4 KB) now load only on pages with an element for them. The public home page stays at 104 KiB (102,794 measured, 108,040 before): the styles of the reading pages and of the account pages (8.1 KB) moved out of `landing.css`. |
| 2026-12-26 | dashboard-home: requests, script and total bytes, every profile and state | requests 37 → 39, script 269 → 848 KiB, total 392 → 971 KiB | #1731 serves Chart.js and the icon library from this site. Visitors downloaded both before, from jsDelivr and unpkg, but the harness blocks other hosts and never counted them. The rise is their size (564,507 bytes) × 1.05. |

**2026-12-26, no budget changed.** The index and the asset page were rearranged so that the ratings come first. Three changes keep them, and the pages that share their files, inside the budgets:

- Their rules moved out of `research.css` into `research-index.css` and `research-asset.css`. The other research pages no longer carry them.
- The asset page no longer loads `api-client.js` with the page. `registry-record.js` fetches it when the registry is live, which is its only use there.
- The loading block of both pages stands where their first notice will be, above an empty body, and the index's pager leaves with the old list while the next one loads. What arrives only adds to the page below it, so nothing on screen moves.

Measured against `main` @ `aa109725e`, both builds in one container, three runs each. Weight is in KiB, with complete / unavailable data; layout shift is the highest of all runs, profiles and states:

| Route | Requests | Style | Script | Total | CLS |
|---|---|---|---|---|---|
| research-index | 25 → 26 | 82.0 → 83.5 | 166.1 → 174.9 | 324.6 → 335.1 / 274.8 → 285.3 | 0.089 → 0.000 |
| asset-detail | 27 → 27 | 82.0 → 82.8 | 185.5 → 176.5 | 331.5 → 323.4 / 292.6 → 284.5 | 0.111 → 0.000 |
| comparison | 26 → 26 | 82.0 → 77.4 | 154.9 → 159.9 | 312.4 → 312.7 / 261.7 → 262.0 | 0.060 → 0.060 |
| watchlist | 16 → 16 | 82.0 → 77.4 | 78.0 → 79.9 | 184.4 → 181.8 / 184.4 → 181.8 | 0.000 → 0.000 |

The comparison page itself did not change. Its layout shift was counted over 16 further runs at 390px: with either build, 3 reach 0.060 and the others 0.022.

## Updating a budget

A budget can rise only with a reason. When a change legitimately adds weight:

1. Build the site and run `node test/perf-baseline.cjs --runs 5 --propose-budgets /tmp/b.json`.
2. Copy only the changed cells into `test/fixtures/perf-budgets.json`. Keep `status` as it is.
3. In the PR, say which cell rose, by how much and why. Link this file.

Lowering a budget needs no reason. A breach fails CI: either reduce the weight or raise the cell's budget with its reason in the same PR. Setting `status` back to `proposed` turns enforcement off for every route, and is the owner's decision.

## Reproduce

```bash
node scripts/build-site.mjs
SITE_DIR=dist node test/perf-baseline.cjs
SITE_DIR=dist node test/perf-baseline.cjs --runs 5 --json report.json --md table.md --propose-budgets proposed.json
```

## Still open (#537)

- [x] Owner review of these budgets, then `"status": "approved"` (2026-12-18).
- [x] A throttled mobile profile, with measured timing budgets (2026-12-18). It is report-only until the owner enforces it.
- [~] A CI-runner record for the throttled profile, before it is enforced. First record: PR #1055, every throttled cell within budget, no `WARN` (one run).
- [x] Asset detail's mobile LCP: 6.3 → 3.86 s (finding 1 above).
- [x] Asset detail's script download before the asset request: the request now starts at about 1.3 s, LCP 3.25 s (2026-12-20).
- [x] Dashboard home's mobile LCP for a new visitor: 4.7 → 3.1 s (2026-12-22).
- [ ] Dashboard home's "ready" time on mobile (4.7 s): its cards wait for all of the page's scripts.
- [ ] Third-party bytes. Every measured route loads `fonts.googleapis.com`, and dashboard home also loads CoinGecko and DefiLlama.
- [ ] An inventory of scripts loaded on routes that do not use them, beyond the chart library.
- [ ] Field (real visitor) measurement. This stays the owner's decision, and nothing here collects it.
