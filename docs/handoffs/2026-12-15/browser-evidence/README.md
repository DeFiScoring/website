# Browser verification evidence, 15 December 2026

Base: main `cabd152`. One cloud session, Linux container. Everything here ran on
**Chromium 158.0.8127.88 only** (`/opt/pw-browsers/chromium`, revision 1243),
driven by Playwright 1.65.2.

## What did not run, and why

- **Firefox and WebKit: not tested.** The network proxy refused
  `cdn.playwright.dev` and `playwright.download.prss.microsoft.com`, so
  `npx playwright install firefox` failed. Both engines appear as "not tested"
  in the matrix reports and are listed in `test/acceptance/engine-skips.json`
  (#140). Nothing in this folder supports a claim about either engine.
- **The lockfile's Chromium did not run.** Playwright 1.65.2 expects revision
  1255 (159.0.8154.6). Only 1243 is installed (`browser/browser-revision.log`
  FAIL). The #597 activation rule asks for the lockfile Chromium, so this run
  does not meet it.
- **No real device and no assistive technology.** 390px is an emulated
  viewport. "200% zoom" is 640×450 CSS px (1280×900 at 200%). The screen-reader
  checks are DOM checks only: names, live regions, table equivalents and focus.
  No screen reader was run.
- **No real sign-in, wallet, email or payment.** Every `/api/*` answer is a
  stub or a fixture, and every other origin is aborted. The exceptions are the
  two workerd suites, which run the real Worker with Google and Gmail stubbed.
- `browser/account-login.log` is empty on purpose. `test/account-login-ui.cjs`
  is a module, not a runnable suite. It ran inside `onboarding` (67/67) and
  `workerd-flow` (27/27).
- `browser/admin-health.log` failed to launch, because it asks for Playwright's
  default browser path. It was re-run with the installed Chromium:
  `admin-health-rerun.log`, 12/12.

## Builds (task 1)

| Build | Command | Result |
|---|---|---|
| `dist/` (Pages) | `npm run build` | 61 pages, 2,401 files. The publish manifest allows every file (`node scripts/publish-manifest.mjs --dir dist --target pages`) |
| `_site/` (Worker assets) | `bundle exec jekyll build` | control build, `research_entry` off |
| flag-on copy | `jekyll build --config _config.yml,flag-on.yml --destination …` | rehearsal (#597) |
| parity | `npm run parity` | 61 pages identical after normalising; only `_worker.js` and `release.json` added, both on purpose |

`t1-routes.json` (from `scripts/audit-routes.mjs`) lists all 127 HTML routes
with title, canonical, robots and sitemap membership:
- 0 files outside the allowlist.
- 1 broken internal link.
- 33 pages with no canonical. Of these, 26 are `noindex` (dashboard and admin)
  and 7 are indexable `/audits/*` pages.

Suites: site-build 99/99, nav 89/89, audit-links 107/107,
internal-paths 68/68, research-entry 40/40, facts 98/98.
`claims` was **140/141 with `dist/` present** and 141/141 without it (see F1).

## Results by task

| # | Task | Result | Evidence |
|---|---|---|---|
| 1 | Build, routes, links, canonical, allowlist | Allowlist and parity pass. **F1, F3 and F4 found** | `t1-*`, `t1-routes.json` |
| 2 | Signed-out research path | `walk.cjs` 65/66: home → index → detail → JSON+CSV export (both parse) → compare → methodology at 1280, 390 and 200%. The one failure is the methodology table at 390px, a known #139 deviation. No uncaught script errors | `walk/`, `screens/walk_*` |
| 3 | URL state, deep links, keyboard, chart tables, SR equivalents | research-index 135, research-asset 171, research-compare 138, research-rating 117, chart-tables 62, data-table 96, saved-views 126, journey (flag on) 63/63, control (flag off) pass. Matrix research views: workflow reached by keyboard at desktop and 390, 0 failures | `browser/`, `matrix/matrix-research.*` |
| 4 | 390px and 200% zoom; engines | Every suite above runs at 1280, 390 and 200%. Default-view matrix: 3 failures (F5) and 30 known deviations. **Engines: Chromium 158 only** | `matrix/` |
| 5 | States | loading, empty, observed-zero, stale, partial, unavailable and demo have passing checks in states 48/48 and the research, portfolio, watchlist and reviewer suites. "No scan yet": badge-score-cases 67/67 (Worker) and `watchlist-states.cjs` in the browser. **F2: a failed watched-wallet list reads as empty** | `states-extra/`, `node/badge-score-cases.log` |
| 6 | Sign-in, reload, return, linking, logout, denial, unavailable session | google-signin-e2e 27/27 on the real Worker in workerd over HTTPS, with Google stubbed. workerd-flow 27/27. flow 18, flow2 22, auth-google, auth-email, account-matrix 165, access-refusals-worker 46 | `browser/google-signin.log`, `node/` |
| 7 | Fixture portfolio journey | `portfolio-journey.cjs`: 42 passed, 0 failed, **3 blocked**. Import (wallet and contract rows, decisions by keyboard, confirm) → exposure → peg-loss scenario → reviewer disposition (If-Match, code, reason). **Blocked:** alert-rule creation. The page says "No metric for a portfolio has a live source yet" (fixture catalogue `metrics.portfolio = []`, #227). Reviewer pages are not linked from owner pages, by role | `portfolio/`, `screens/portfolio_*` |
| 8 | Report as PDF, CSV and JSON | `report-export.cjs` 20/20 for the watermarked sample report on `/dashboard/audit-toolkit/`, with jsPDF served from the npm tarball. Total $346,000 equals the sum of the 5 rows, and is the same in the JSON, the CSV and the PDF text. The composite is withheld (0 of 8 modules observed) and agrees in all three, as do module statuses, the schema and the watermark. **Not exercised:** a wallet-subject report (the injected wallet was overwritten by `wallet-connect.js`, so the second run is the sample again). **Not built:** the Pro report workflow (#743, #774–#782). This page is the RWA research export, ungated "open beta"; pricing lists PDF export under Plus only | `report/` |
| 9 | API, ratings, embed, MCP, portable export on one frozen fixture | **Within the research fixture** (`ds-demo-2026-12-01`, 30 assets): index, detail, rating permalink, JSON and CSV export, 476 checks, 0 mismatches. **Not possible on the same fixture:** `/api/v1` reads D1, not `assets/fixtures/research/`. Its own suites pass (read-api-v1 66, read-api-v1-caps 156, v1-dispatch 47, v1-payloads 99, api-contract 99, api-keys 43, quota-api 26). Embed: wallet badge only (badge-score-cases 67, share-card 89). Asset embeds are #799. **MCP: not built** (#800). Portable export: account-export 21/21. The cross-surface rehearsal is #807, **blocked** | `parity/`, `node/` |
| 10 | Evidence and filing | This folder. F1–F7 are filed below; nothing skipped or blocked is counted as a pass | — |

## Failures found (filed against their owning issues)

- **F1:** `test/claims.mjs` "no page sells a simulator" fails whenever `dist/`
  exists. The admin-only walker in `adminOnlyScripts()` skips `_site` but not
  `dist`, so `dist/admin/nodes/index.html` counts as a non-admin loader of
  `admin-nodes.js`, and `admin-nodes-view.js` stops being exempt. Reproduce:
  `npm run build && node test/claims.mjs` gives 140/141; move `dist` away and
  it gives 141/141.
- **F2:** `/dashboard/watchlist/` shows "No watched wallets yet" when
  `GET /api/watched-wallets` answers 500 or 503. An outage reads as empty
  (`assets/js/dashboard-watchlist.js` `render()` reads `list.entries || []`
  without checking the status). See `states-extra/watchlist-states.json` and
  the screenshots.
- **F3:** `/research/watchlists/` links `/dashboard/watchlist.html`. The page
  is built at `/dashboard/watchlist/`, and no `.html` file exists in either
  build.
- **F4:** the seven indexable `/audits/*` pages (six are in the sitemap) have
  no canonical link and no Open Graph or Twitter metadata, and every one
  carries the site-wide generic description. `_layouts/audit.html`
  does not include `head.html`.
- **F5:** `test/acceptance/views.json` expects the heading "Market
  Intelligence" on `/dashboard/market-intel/`. The page has been titled "Usage
  telemetry" since `caf232b` (#135), so the default-view matrix fails 3 cases.

- **F6** (pre-existing on main, not in CI): `node scripts/test-manifest.mjs`
  reports 24 problems. Scripts are unclassified (for example
  `test/risk-cohort-public-reads.mjs`, `test/table-markup-baseline.mjs` and
  `test/validation-pilot-cases.mjs`), and workflow lists are unlisted. As a
  result `test/test-manifest.mjs` is 24/25.
- **F7** (pre-existing on main, not in CI): `test/claims-register.mjs` is
  38/40. The published `prototype/713/` pages hold 20 unregistered
  claim-class matches ("credit score", "SLA", …), so the register counts 96
  against 146 hits.

Both F6 and F7 also fail on a clean main checkout without this folder.

Already known, not filed again: the methodology tables overflow at 390px
(#139 known deviation, `methodology.md:16-19`), focus-on-heading (#136),
unknown-path status (#80) and focus indicator (#139).

## Scripts

`scripts/` holds the scripts written for this run. They take absolute paths
from this session (`/home/user/website`, the scratch `vendor/` jsPDF tarballs)
and are kept as a record, not as suites. `run-browser.sh` is the order the
repository's browser suites were run in.

## Fixed on this branch

F1, F2 and F3 are fixed on `claude/dreamy-sagan-udye7x` (see `_changelog/138-watched-wallets-unavailable.md`).
`test/canvas-inventory.mjs` had the same `dist/` leak as F1 and is fixed with it.
With `dist/` present, `npm test` gives 251/251 suites and 14,139/14,139 checks.
`test/states-a11y.cjs` gives 105/105 on the fix, and 75/105 on the previous
watchlist page.

## Where each failure was filed

| Finding | Issue comment |
|---|---|
| F1 claims check fails with `dist/` present | https://github.com/DeFiScoring/website/issues/581#issuecomment-7753985652 (closed issue; this is a regression of its rule) |
| F2 watched-wallet outage reads as empty | https://github.com/DeFiScoring/website/issues/138#issuecomment-7753986035 |
| F3 broken `/dashboard/watchlist.html` link | https://github.com/DeFiScoring/website/issues/226#issuecomment-7753986385 |
| F4 `/audits/*` canonical and social metadata | https://github.com/DeFiScoring/website/issues/79#issuecomment-7753986636 (no narrower owner found) |
| F5 stale matrix heading | https://github.com/DeFiScoring/website/issues/139#issuecomment-7753986916 |
| F6 test manifest drift | https://github.com/DeFiScoring/website/issues/556#issuecomment-7753987186 |
| F7 unregistered claims in published prototype pages | https://github.com/DeFiScoring/website/issues/713#issuecomment-7753987487 |

Blocked or not built, and not filed as failures: portfolio alert-rule creation
(#227: no portfolio metric), the MCP service (#800), asset embeds (#799), the
Pro report workflow (#743) and the cross-surface rehearsal (#807).
