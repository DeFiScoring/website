# Session 06 handoff: portfolios and quantitative finance (2026-12-24)

Base `main` @ `aed0ebd7`. Synthetic data only. This session merged and deployed nothing, applied no migration to a real database, and turned no flag on. It continues `docs/handoffs/2026-12-23/quantitative-risk-S07.md`.

## Open pull requests

| PR | Head | Issues | What it does | Needs first |
|---|---|---|---|---|
| DeFiScoring/website#1363 | `80091ed5` | #829 | Dated FX and settlement refuse conflicting, late and unusable inputs | nothing |
| DeFiScoring/website#1391 | `a033fe14` | #230, #231, #519 | Look-through, concentration and scenario routes; migration 0066; off | nothing |
| DeFiScoring/website#1408 | `2b3d6e87` | #231 | Stress lab page; off | #1391 |
| DeFiScoring/website#1473 | `a713b9c4` | #847, #1024 | Private portfolio routes, one plan limit, shared cutoff; migration 0069; off | #1408 |
| DeFiScoring/website#1486 | `b82f2ee4` | #845 | Portfolios page and file import on the real routes; off | #1473 |
| DeFiScoring/website#1493 | `31f97e3a` | #233 | A saved portfolio view pinned to one stored run, with the Views menu on the portfolio page; off | #1391 |
| DeFiScoring/website#1465 | `94f93c23` | — | Daily limits hold when requests arrive together | nothing |
| DeFiScoring/website#1474 | `9639998d` | #849, #851 | Checks against exact fractions, and the defects they found | nothing |
| DeFiScoring/website#1477 | `87217b94` | #766 | Treasury coverage counts a pledged claim once | nothing |
| DeFiScoring/website#1484 | `878e0890` | #231, #519 | Price shocks act on the whole collateral of a loan | nothing |
| DeFiScoring/website#1485 | `fdf52898` | #515, #522, #762 | Each redemption, reuse and liquidation claim counted once | nothing |

The pull request that carries this file also holds the reviewer pack for #749 and a real check for #852.

The owner merged #1365, #1366, #1381, #1389 and #1410 on 2026-12-23.

`test/manifest.json` is the only file where these conflict: keep both sides' suites. Merge `main` in; do not rebase.

## Issues

No issue is ready to close: the pull requests above are not on `main`, or something outside this session is missing.

| Issue | State | What is left | Who |
|---|---|---|---|
| #847, #1024 | Built in #1473 | Merge; apply migrations 0056 and 0069 | Owner |
| #844 | On `main`; routes in #1473 | Merge | Owner |
| #845 | Built in #1486 | Real phones and wallet apps; frames (#833) | Owner; design |
| #848 | Store, scheduler and watchdog on `main` | A read source (#767, #785), AI reservation (#858), alert handover, then a scheduled job | Data and billing sessions |
| #849 | Criteria pass on fixtures; #1474 | Real chain records (#767) | Data sessions |
| #850, #851, #852, #812, #815 | Criteria pass on fixtures except frames | Frames and real-device evidence (#833) | Design |
| #226 | On `main`, off | Migration 0060, flag and quota values; then the legacy list import | Owner |
| #233 | On `main`; pinned portfolio views in #1493 | A list of stored runs to choose from; concentration and incident screens; migrations 0064 and 0066 | Next session; owner |
| #230, #231, #519 | #1391, #1408, #1484 | Price snapshot and value shares (#110, #113) | Data sessions |
| #515, #522 | #1485 | Reserve evidence (#194), measured haircuts (#113), trade sizes (#177) | Data sessions |
| #749 | On `main`; reviewer pack ready | Two independent people | Owner |
| #760 | On `main` | Serve model 2026.12; independent review | Owner |
| #829 | #1363 | Real rate and holiday source; routes; frames | Owner; design |
| #825 | On `main` | DS-18 definitions checked against the source study | Owner |
| #509, #511, #512, #516, #520, #771, #783, #784, #826, #827 | Unchanged | See the table in the S07 handoff | As listed there |
| #116, #224 | Epics | Their children | — |

## Owner decisions

1. **Is the merge hold on `main` over?** It was posted on #200, and pull requests were merged after it.
2. **#850, rounding.** A loan at 0.99996 is classed as breached but shows `1.0000`. Recommended: round toward danger.
3. **#1477, pledged claims.** A claim pledged to several facilities now backs none of them. Recommended: keep, until pledge order is recorded.
4. **#1484, debt under a shock.** Debt is held constant, because the asset owed is not recorded. Recommended: keep, and say so on screen, as it does now.
5. **#749.** Name two reviewers. They start from `docs/validation/lookthrough-review/review-pack.md`.
6. **Turning things on.** Migrations 0056, 0059, 0060, 0064, 0066 and 0069; flags `SAVED_VIEWS_API_ENABLED`, `PORTFOLIO_API_ENABLED`, `PORTFOLIO_RISK_API_ENABLED`, `portfolios_page` and `stress_lab`. All stay off until you decide.

## Checks

Run each suite with `node --no-warnings --import ./test/lib/net-guard.mjs test/<suite>.mjs`.

- **Full run, 557 suites,** on `main` with all twelve branches merged: 555 passed. The other two also fail on `main`:

| Suite | Why |
|---|---|
| `risk-pro-prototype` | Compares paths that depend on where `node_modules` is; fails only in a linked checkout like this one |
| `portfolio-usage-residual` | T14; the fix is in #1344 and #1464 |

- That run used #1493 at `7ed2bff9`. Its later commit (the Views menu) was merged in afterwards, and the 10 suites closest to it pass.
- **Browser:** `portfolios-browser` 56/56 at 1280, 390 and 320 px; `portfolio-import-a11y.cjs` 60/60; `portfolio-analysis-a11y.cjs` 177/177 and `saved-views-a11y.cjs` 141/141 on #1493. Chromium only.
- **Hosted CI:** still queued on every head above when this was written, so not a result.
- `published-links` (6 failures) and `claims-register` (2) also fail on `main`. None names a file from this session.

## Next actions

1. Read hosted CI on the heads above and fix real failures.
2. After #1391 merges, merge `main` into #1408, then #1473, then #1486. #1493 needs only #1391.
3. Add the runner lines requested on #200.
4. Then #233: list the stored runs of a portfolio, so one can be opened and pinned without its link.
