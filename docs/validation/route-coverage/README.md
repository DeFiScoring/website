# Route coverage and design-to-code gap analysis · DFS-20261218-S38

Session S38, 18 Dec 2026. Claims: #741 (P26 route walk on the implemented site) and the emulated part of #742 (P12). Feeds #833 (UI release gate) and #713.

This work does not duplicate the design tickets owned by Sessions 05, 06, 09, 16, 17 and 23. It complements two open PRs:

- [#972](https://github.com/DeFiScoring/website/pull/972) holds the U-ID release gate for #833. Every device cell in it is unrun.
- [#905](https://github.com/DeFiScoring/website/pull/905) audits the **prototype boards**.

This folder covers the **implemented routes**.

| File | What it is |
|---|---|
| `routes.json` | Registry of all 83 implemented routes: workflow, audience, flag, U-IDs with phone/desktop frames, tickets. |
| `sweep-before.json` | 414 emulated loads on main `76276ffc` (before any S38 change). |
| `sweep.json` | 791 emulated loads on `89ee1cf5` (S08N, 2026-12-23), at the seven widths of #833. `retests` lists the routes loaded again after a fix. |
| `mobile-report.json` | The eight mobile report checks of #833 on `/dashboard/reports/` and `/pricing/`, at five phone widths in emulated Chromium. Written by `node test/pro-mobile-report.cjs --record`; `scripts/validation/ui-release-gate.mjs` reads it. |
| `matrix.md` | Generated route coverage matrix: before and after for each route. The generator fails on an orphan or unswept route. |
| `prompts.md` | Claude Design prompts for the interfaces with no frame and no owning session. |
| `failures/` | One screenshot per open failure, named `route.persona.width`: the evidence for each open failure in `docs/validation/ui-release-gate.json`. |
| `screenshots/` | S38's `before.*`, `after.*` and `state.*` pictures. The repository ignores this folder name, so they were never committed. |

Reproduce:

```bash
npm run build
```

```bash
node scripts/validation/route-coverage-sweep.cjs
```

```bash
node scripts/validation/route-coverage-matrix.mjs
```

```bash
SITE_DIR=dist node test/s38-ui-fixes.cjs
```

## Update of 2026-12-23 (DFS-20261223-S08N)

- **Widths.** The sweep now covers 320, 360, 375, 390, 430, 768 and 1440 px. The four added widths load each route once, with its last persona.
- **Routes.** 83 routes are built. The 15 new ones (methodology pages and `/research/dependencies/`) had no registry row and have one now.
- **Found at 768 px.** The `/research/` table makes the page scroll sideways. The fix is in open pull requests #1387, #1412 and #1479, so it is recorded here as a failure and not fixed a second time.
- **Fixed.** The home page has a skip link. The six audit report pages have one main heading instead of two.
- **Corrected probe.** A page passes the skip-link check when its first Tab stop is already inside `<main>`. The research pages move focus to their heading, so they were reported by mistake.
- **Result.** No probe fired on 82 of 83 routes.

With `ONLY`, the sweep replaces the results of the matching routes and keeps the rest.

## Page width on phones: what the recorded sweeps missed

The sweep read only the width of `<html>`. Below 720 px the dashboard pages hide what is too wide instead of scrolling, so both recorded sweeps say "no sideways scroll" for pages that cut text off at the right edge:

| Pages | Width they needed |
|---|---|
| The six audit reports, at 390 and 320 px | 464 to 542 px |
| The audit directory, at 320 px | 336 px |
| The ten RWA tool pages, at 320 px | 332 px |
| Dashboard home and risk profiler, signed in, at 320 px | 371 and 376 px |

These pages now fit. The probe reads the width of `<body>` as well, but the recorded sweeps have not been run again since.

`test/page-width.cjs` keeps it that way. It opens every built page at 390 and 320 px, the dashboard pages signed in too, and fails if a page is wider than the screen or a line of text runs past its right edge outside a scroll box. Six prototype boards are listed there as exceptions at 320 px.

The same visit measures the controls. On a touch screen every button, select and menu row must be 44 px high or take a press over that height (40 px is enough where a neighbour stands in the way), and every field must have 16 px text, an edge of at least 3:1 and a hint of at least 4.5:1. No text may be under 12 px, on a phone or at 1440 px, except the labels inside a chart. The rules that all pages share are at the end of `assets/css/footer.css`, the one stylesheet every page loads. Prototype pages are left out of this part.

The sections below are the S38 record of 18 December.

## What was executed and what was not

| Check | Status | Evidence |
|---|---|---|
| Emulated Chromium at 320×568, 390×844 and 1440×900, every built route, signed-out, member, Pro and admin fixtures | **Executed** (414 loads before, 414 after) | `sweep-*.json`, `matrix.md` |
| Keyboard: first 15 Tab stops, skip link, focus inside `<main>`, visible indicator | **Executed**, emulated | sweep `focus*` fields; `test/s38-ui-fixes.cjs` |
| Text contrast (solid backgrounds only, so gradients and images are under-reported) | **Executed**, emulated | sweep `lowContrast` |
| Denied access: admin as signed-out, member and admin; `/admin/nodes/` as member | **Executed** | `screenshots/*admin*` |
| Interrupted session: `/api/auth/me` OK, then every data call 401, on 6 routes | **Executed** (390 only) | #1043 |
| Unknown deep links (`/no-such-page/`, `/dashboard/no-such-view/`, `/research/no-such-view/`) and `/research/asset/` with no id | **Executed** | `state.dashboard__no-such-view`, #1039 |
| Router reachability of every built page under an API-owned prefix | **Executed** (real router module) | #1035, `test/pages-router.mjs` |
| Physical iOS Safari and Android Chrome | **Not run** | No device available to this session |
| Screen reader (VoiceOver, TalkBack, NVDA) | **Not run** | |
| 200% text zoom, reduced motion, 360/375/430/768 widths | **Not run** in this sweep | #905 covers these on prototype boards only |
| Live production (`defiscoring.com`) | **Not run** | The host is not reachable from this session. All results are from a local build of the same revision |
| Participant study (6 borrower, 6 advisor, 4 engineer) | **Not run** | Needs owner authorization (#742) |

A `pass` in `matrix.md` means only that no emulated probe fired.

## 1–6 · Route and workflow inventory

All 68 routes are in `routes.json`. 27 of them carry U-IDs U001–U033. The rest map to extension tickets.

| Workflow | Routes | Notes |
|---|---|---|
| Public application | 23 | Home, pricing, methodology, trust, terms, privacy, disclaimer, 404, audit directory (7), and 9 research views behind `research_entry` (off). |
| Authenticated customer | 14 | Dashboard, score, portfolio, alerts, watchlist, scanner, approvals, report-issue, account, privacy, research watchlists, views and alert rule. |
| Personal Pro | 5 + 2 report + 2 billing + 1 wallet | Reports (`pro_reports` off), inbox, workspace, dossiers, flows and usage (`pro_shell` off), plus research portfolio and import. While their flag is off, flagged routes are hidden from the sidebar, stay reachable by URL, and render labelled SAMPLE data or a plan gate. |
| Advisor and institutional | 11 | RWA dossiers (9), and review incident, report and verify. |
| AI analysis | 3 | Risk profiler, AI risk advisor, AI RWA advisor. |
| Developer API, embeds, MCP | 3 | `/api/`, `/api/migration/`, `/badge/`. API keys live on `/dashboard/settings/`. **No MCP route exists on main.** The read-only MCP server is in open PR #995 (S06/S10), with no UI. |
| Super Admin and operator | 3 | `/admin/` (7 tabs), `/admin/nodes/`, `/dashboard/market-intel/` (needs `ADMIN_TOKEN`). |

## 7 · Design-to-code reconciliation

Source: `docs/design/issue-713/coverage-map.md` (203 checks), with owners taken from each #716–#742 coverage table.

- **33 checks sit on implemented routes** (U001–U033). Each one maps to a built route. U023 pricing has no phone frame and U005 alerts has no desktop frame. Both belong to S05.
- **170 checks have no route yet.** Most are owned by S05, S06 and S16 tickets and are not reworked here.
- **Built routes with no U-ID:** reports, inbox, workspace, dossiers, flows, usage, the research subviews, trust, methodology, API, badge, admin/nodes, market-intel and the states gallery. Each is mapped to its extension ticket in `routes.json`, so none is ownerless.
- **Design gaps that no session owns** (9 checks):

  | Check | Ticket | Missing |
  |---|---|---|
  | U007, U008 | #738 P23 | Missing-scope and unavailable-data frames for the AI profiler and advisor (both Partial). See prompt 2. |
  | U032, U177, U183 | #739 P24 | Admin Health phone frame (Partial); source policy and recovery rehearsal have desktop frames only. See prompt 3. |
  | U197 | #741 P26 | Methodology frame (Partial). See prompt 4. |
  | U093–U095 | #742 P12 | Keyboard and zoom run, physical-device test, accessibility audit. Evidence, not frames. |

- **Implemented, but behind the design:**
  - `/trust/` shows live component status only. There is no incident history (U196) and no dated correction list (U203), though T26Status has frames for both. No built page links to `/trust/`; #541 (S17) owns the footer link.
  - `/dashboard/portfolio-rwa-exposure/` has two chart canvases with no text alternative (residual for #137).

## 8–14 · Verification results (emulated)

| Task | Result |
|---|---|
| 8 Navigation and deep-link recovery | Unknown paths return a real 404 with Back home / Open dashboard. Flag-off routes open by URL with labelled sample data. **Defects:** `/api/migration/` was unreachable in production (#1035, fixed). An asset link with no id quoted `''` (#1039, fixed). `/trust/` is orphaned (#541). |
| 9 Mobile 390×844 | No document overflow on any route. |
| 10 Small screen 320×568 | One overflow: `/badge/` (#1038, fixed). |
| 11 Desktop 1440×900 | No overflow. At 1440 a keyboard user needed 15 Tab presses to reach dashboard content (#1034, fixed). |
| 12 Loading, empty, stale and missing data | The states gallery shows loading on purpose and is exempt. **Defect:** a failed Alerts load showed the empty state (#1043, fixed for Alerts). |
| 13 Denied access and interrupted session | **Defects:** admins also saw the lockout card, and non-admins were told "Not signed in" (#1032, fixed). An expired session made watchlist, reports and settings ask the user to sign in while the wallet bar still showed signed-in and PRO, and the overview reported it as a source outage (#1043, open). |
| 14 Keyboard and accessible charts | No skip link on dashboard or admin (#1034, fixed). Prose links at 2:1 contrast (#1033, fixed). Six unlabelled controls (#1037, fixed). Scanner button at 3.16:1, two `h1` elements, brand twice in 13 titles (#1036, fixed). RWA exposure canvases (#137, open). |

Clean routes (no probe fired across all personas and widths): **22 → 54 of 68**. What remains: skip links on home, audits and research (listed in #1034 and out of this fix), two `h1` on the six audit report pages, and the #137 canvases.

## 15 · Incomplete journeys

| Journey | Gap | Owner |
|---|---|---|
| Report | `/dashboard/reports/` runs on device only, behind `pro_reports`. Signed out and Free both show the gate. Issued copies, recipient access and corrections (#780, #781) have no route. | S05 / #724 and the #774–#782 implementers |
| Wallet | Flows (#852) and coverage ledger (#812) exist only as `pro_shell` samples. A member watchlist with an expired session asks for sign-in under a signed-in wallet bar. | #1043 (open part), #812 |
| Billing | Settings covers wallets, billing and keys on one page. Usage (#860) is a sample behind `pro_shell`. There is no renewal-exception or failed-payment route (U-IDs under #736 P21, S06). | S06 |
| AI analysis | The profiler and advisor have no designed missing-scope state (U007, U008). There is no human-review or escalation route (U173, U174). | #738 P23 (unclaimed), prompt 2 |
| Developer and MCP | No MCP connection, consent or revocation UI on main. #995 adds a server and no UI. | #727 P11 (S06), #995 |
| Super Admin | Health has no phone frame, and source policy and recovery rehearsal have none either (U032, U177, U183). | #739 P24 (unclaimed), prompt 3 |

## Issues filed (all claimed by DFS-20261218-S38)

#1032, #1033, #1034, #1035, #1036, #1037, #1038 and #1039 are fixed on this branch. #1043 is fixed for Alerts, and its shared session-ended part stays open. Before filing, each issue was searched against the open issues, the design tickets and the open PRs.
