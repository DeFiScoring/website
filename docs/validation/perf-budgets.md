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
- The index filter form appears with the first answer. Its Cohort and Snapshot options come from that answer, and it appears for an outage too.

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
2. **Asset detail, unavailable, at 390px: 0.111**, down from 0.200 and with a budget of 0.14. The remaining shift is the unavailable block replacing the loading block above the registry record panel.
3. The residual 0.04–0.09 on the research pages with complete data is the demo and coverage banners inserted above the results. That content depends on the data, so it cannot be reserved before the answer.

## Budget changes

Each rise is also recorded in the `changes` list of `test/fixtures/perf-budgets.json`.

| Date | Cells | Change | Reason |
|---|---|---|---|
| 2026-12-18 | asset-detail, every profile and state | script 179 → 195 KiB, total 339/282 → 355/297 KiB (complete/unavailable), requests +1 | #994 (S15, #538) added the shared browser API client `api-client.js` (14.3 KiB) to the asset page; the registry panel reads through `DefiApi` instead of a direct `fetch`. It merged after enforcement but its checks ran before, so `main` measured 189,286 script bytes against 183,296. Same rule: measured max × 1.05. |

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
- [ ] Throttled mobile and CI profiles. This is still one unthrottled machine, so the timing budgets are the published thresholds, not measured ones.
- [ ] Third-party bytes. Every measured route loads `fonts.googleapis.com`, and dashboard home also loads jsDelivr, unpkg, CoinGecko and DefiLlama.
- [ ] An inventory of scripts loaded on routes that do not use them, beyond the chart library.
- [ ] Field (real visitor) measurement. This stays the owner's decision, and nothing here collects it.
