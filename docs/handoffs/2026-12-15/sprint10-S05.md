# Sprint 10 · S05 handoff: public research frontend, UX and browser acceptance (2026-12-15)

Primary issues: #108 #136 #137 #138 #139 #140 #216–#220 #533–#538 #564 #565 #579 #597. Assigned PR: #678.

Everything below was **run in this session**, in a cloud container, on synthetic fixtures. A passing fixture is not user research and not production readiness. `research_entry` stays `false`: the flag-on build is a scratch copy only.

## Environment

| | |
|---|---|
| Browser | Chromium 158.0.8127.88, headless, Playwright 1.65.2 (lockfile pin) |
| Firefox / WebKit | **not installed**; their download hosts are refused here. Not tested; no result is claimed |
| Machine | Linux, 4 vCPU Intel Xeon 2.30 GHz, 16 GB, Node 22.23.5, no throttling |
| Builds | Jekyll 4.4.1 on `main` @ `4f50091a` (flag off; flag-on copy); `node scripts/build-site.mjs` on `main` @ `4f50091a` and on PR #678 @ `79b04c76` |

## Tested revisions and results

| Suite (Chromium) | Revision / build | Result |
|---|---|---|
| research-index-a11y | #678 @ `79b04c76`, Node build | 135/135 |
| research-asset-a11y | same | 141/141 |
| research-compare-a11y | same | 138/138 |
| research-rating-a11y | same | 117/117 |
| research-export-a11y | same | 45/45 |
| states-a11y | same | 48/48 |
| access-state-a11y | same | 57/57 |
| chart-tables-a11y | same | 62/62 |
| data-table-a11y (1280, 390, 200%) | same | 96/96 |
| asset-watchlist / saved-views / threshold-rule | same | 111/111, 126/126, 87/87 |
| portfolio-analysis / portfolio-import / onboarding | same | 105/105, 60/60, 67/67 |
| registry-record / reviewer-incident / reviewer-report | same | 58/58, 81/81, 78/78 |
| research-journey-a11y, control `--expect-off` | `main` `4f50091a`, Jekyll, flag off | exit 0 (refusal, as required) |
| research-journey-a11y, rehearsal | same, flag-on copy (digest `2fba74cd…`) | 63/63, exit 0 |
| acceptance browser matrix (#139) | `main` `4f50091a`, Jekyll | 0 failures. 390×844, 1280×800 and 200% zoom. All four workflow steps reached at both sizes; states loading/empty/degraded observed. 8 known deviations, each linked (#136 ×6, #80 ×2) |
| workerd keyboard flow (#565) | `main` `4f50091a`, Jekyll, real Worker | 27/27 at 1280×800 and 390×844, with the seeded 2026-12-13 CSV checked |
| perf-baseline (#537) | `main` `4f50091a`, Node build, 5 runs | 32/32 structural checks; numbers in `docs/validation/perf-baseline.md` |
| browser-env (#579, offline) | this branch | 34/34 |
| `npm test` | #678 @ `79b04c76`; #694 @ `2baba6b0` | all suites pass (see the note on `canvas-inventory`) |

Screenshots: none taken for acceptance; screenshots alone are not counted. First-failure captures (harness) were empty: no suite failed on a current build.

## Pitfalls found while running (local only, CI unaffected)

- `test/workerd-flow.cjs` defaults to `_site/`. A stale local `_site/` (here from 10 December) fails the compare step; with `--site <fresh Jekyll build>` it passes 27/27. CI builds `_site/` fresh.
- `test/canvas-inventory.mjs` also scans `dist/` when it exists: a local Node build makes it fail 32/43. Without `dist/` it passes.
- `scripts/build-site.mjs` joins `SITE_OUT` onto the repository root, so an absolute path lands inside the checkout.

## Task status

| # | Task | Status | Evidence / blocker |
|---|---|---|---|
| 1 | #535 reconcile PR #678 | **S05 part done; PR owned by S11** | CodeQL `js/xss-through-dom` on `data-table.js` fixed in `8c6d2b5e` (density limited to its two values, class attributes escaped, 3 checks, 2 fail with the fix reverted). Main merged (`79b04c76`); `npm test` passes. S11 merged it into its dimensions migration (`ae2edeb6`) and is still pushing to the branch, so S05 makes no further pushes there. SUITES lines were already requested on #200 by S11 |
| 2 | #535 migrate research tables | **Not done by S05** | S11 migrated asset detail evidence and dimensions on #678. Index waits for the server-sort contract (#217); compare is transposed |
| 3 | #136/#216 signed-out journey | **Fixture-verified; live blocked** | Rehearsal 63/63 and control pass on `4f50091a`. Live views need the index, rating and compare API decisions (S07/S08). Flag unchanged |
| 4 | #217 asset index | **Fixture-verified; live blocked; new finding** | 135/135. Layout shift 0.43–0.46 once data arrives (perf report, finding 1) |
| 5 | #218 asset detail | **Fixture-verified; live blocked; new finding** | 141/141. Layout shift 0.34–0.40 (1280) and 0.40–0.54 (390) |
| 6 | #219 peer comparison | **Fixture-verified; live blocked; new finding** | 138/138. Layout shift 0.51–0.59 |
| 7 | #220 methodology, changelog, history | **Fixture-verified; live blocked** | 117/117. Needs ratings and methodology-changes routes (S08) |
| 8 | #138 shared states | **Verified** | states 48/48, access-state 57/57 |
| 9 | #137 table equivalents | **Verified, 1 gap** | chart-tables 62/62, canvas-inventory 32/32. A no-JavaScript chart case is still unconfirmed |
| 10 | #534 chart standards | **Not started** | |
| 11 | #533 tokens and contrast | **Not started** | Palette choices need owner approval |
| 12 | #536 search and breadcrumbs | **Not started** | Use `/api/v1/resolve` |
| 13 | #538 API client | **On main** (`assets/js/api-client.js`) | Screen migration is blocked by the same live-contract decision as 3 |
| 14 | #537 performance | **PR #694 (report-only baseline)** | Budgets, CI step, CI/mobile profiles, third-party bytes and unused-script inventory remain |
| 15 | #139 desktop/390/200% | **Verified in Chromium** | Matrix: 0 failures, 8 linked deviations |
| 16 | #564/#565 workerd, workflow steps, CSV | **Verified** | workerd flow 27/27; matrix workflow evidence at both sizes. The account export by keyboard stays unimplemented, linked to #566 |
| 17 | #140 Chromium/Firefox/WebKit | **Chromium only** | Firefox and WebKit cannot be installed here. Manual protocol: `docs/accessibility-manual-pass.md`. Real-device and assistive-technology passes are outstanding (handoff below) |
| 18 | #579 pinned browser, retries, traces | **Verified offline** | browser-env 34/34. Pinned-image and CI behaviour is S03's workflow |
| 19 | #597 flag-off/flag-on rehearsal | **Verified locally** | See the table above. CI runs both through S03's workflow |
| 20 | #108 acceptance matrix | **Not produced** | This file is the per-task input. Fixture results are kept apart from user research (none) and production readiness (not assessed) |

## Remaining accessibility and engine checks (need a person or another machine)

ChatGPT/Codex or a person with a real browser:
1. Firefox and WebKit: run `node test/acceptance/browser-matrix.cjs --views test/acceptance/views-research.json --engines firefox,webkit` on a machine where `npx playwright install firefox webkit` works, and attach the JSON.
2. A screen reader (NVDA + Firefox, VoiceOver + Safari) through the journey home → index → asset → compare → export, following `docs/accessibility-manual-pass.md`.
3. A real phone at 390px and the OS text-size setting at 200%.

## Requests

- **S03 / #200:** a CI step for `node test/perf-baseline.cjs` (check mode, Chromium, needs the site build) once #694 is reviewed.
- **Research screens (#217/#218/#219):** reserve the results area's height before data arrives. The perf tool shows the effect.
- **S07/S08:** the live contracts listed in tasks 3–7.

## Resume action

```bash
git fetch origin main claude/optimistic-einstein-7kiclu-s05-537
git checkout claude/optimistic-einstein-7kiclu-s05-537
bundle exec jekyll build --destination /tmp/s05-site
SITE_DIR=/tmp/s05-site node test/perf-baseline.cjs
```

Then, in order:
1. Watch #694 CI.
2. Fix the research layout shift (task 4–6 finding) and re-measure.
3. Start #534 (chart-question catalogue) or #536 (subject search through `/api/v1/resolve`).
