# Session 07 handoff: quantitative risk (2026-12-23)

Session `DFS-20261223-S07`. Base `main` @ `92d2a056`. Synthetic data only. This session merged and deployed nothing, and applied nothing to a database.

## Open pull requests, in merge order

| PR | Issues | What it does | Needs first |
|---|---|---|---|
| DeFiScoring/website#1363 | #829 | Dated FX and settlement refuse conflicting, late and unusable inputs | nothing |
| DeFiScoring/website#1365 | #825, #827 | Exit depth and mandate limits refuse unusable claims and exceptions; adds the assumptions grid | nothing |
| DeFiScoring/website#1381 | #771, #767 | Out-of-range money-weighted rates; unusable settlement inputs | nothing |
| DeFiScoring/website#1389 | #522, #515 | Shared exit depth counted once; redemption-run inputs checked | nothing |
| DeFiScoring/website#1366 | #229, #230 | Portfolio amounts named by price currency; later relationships not followed | nothing |
| DeFiScoring/website#1391 | #230, #231, #519 | Look-through, concentration and scenario routes, migration 0066, off | #1366 |
| DeFiScoring/website#1408 | #231 | Stress lab page, off | #1391 |

DeFiScoring/website#1362 (one #156 release note) is merged. Every branch above now contains it.

## Issue status

No issue is ready to close: each one below waits on something this session cannot supply.

| Issue | On `main` or in a PR | What blocks closing | Who acts |
|---|---|---|---|
| #230 | #1366, #1391 | A stored price snapshot, and the rule that turns relationship ratios into value shares (#110, #113). | #110 and #113 sessions |
| #231 | #1391, #1408 | Migration 0066 applied. Shock values (#113). A portfolio list route. Stored depth and dependency evidence. | Owner; #113; portfolio routes |
| #509 | On `main` | Risk-research review. Licensed liquidation episodes. | Owner |
| #511 | On `main`, walk-forward block included | Comparison on recorded data (#245, #248, #249). Horizons and minimum counts (#176). | Data sessions; owner |
| #512 | On `main` (#1349) | Limit values, which the owner left unset until a baseline measurement | Owner |
| #515 | On `main`; #1389 | Reserve evidence and its type (#194). Default haircuts and delays replaced by measured ones (#113). | #194; #113 |
| #516 | On `main` (#1244) | Review | Reviewer |
| #519 | On `main` (#902); #1391 | #1391 merged. Stored dependency evidence. | Owner; data sessions |
| #520 | On `main` | Reviews. Recorded events for replay (#245, #507). Runner line is in #1367. | Reviewer; data sessions |
| #522 | On `main` (#896); #1389 | Specification review. Trade sizes (#177). | Reviewer; #177 |
| #749 | On `main` | Two independent reviewers | Owner |
| #771 | On `main` (#977, #1225); #1381 | Independent decision on the research result | Reviewer |
| #783, #784 | On `main` (#1351) | Server routes. Design frames. Screen-reader and paper review. | Design; accessibility reviewer |
| #825 | On `main`; #1365 | DS-18 definitions checked against the source study, which is not in the repository | Owner |
| #826 | On `main` | Licensed event timelines. Independent reviewer. | Owner |
| #827 | On `main`; #1365 | Routes and store. Design frames. Screen-reader review. | Design; accessibility reviewer |
| #829 | On `main`; #1363 | Real rate and holiday source. Routes. Design frames. | Owner; design |

## Owner decisions, 2026-12-23

- **#230:** look-through totals and concentration use net exposure. Recorded in #1391.
- **#231:** saved scenario runs are kept for one year. The clean-up is in #1391, off until `SCENARIO_RUN_PRUNE_ENABLED` is `"true"`.
- **#515:** the default haircuts and delays stay provisional until a baseline measurement.
- **#825:** the DS-18 definitions stay unconfirmed.

## Checks

- Rerun on `main` @ `266da9dd`: `liquidation-cascade` 54/54, `validation-tail-risk` 47/47, `walk-forward` 46/46, `return-series` 45/45, `validation-advanced-entry` 46/46, `scenarios` 122/122, `stress-propagation` 28/28, `lookthrough-graph` 39/39, `residual-risk-batch2` 45/45, `residual-risk-ledgers` 76/76, `risk-pro-report-sections` 28/28, `risk-as-known-replay` 15/15.
- Full runner list on #1363, #1365, #1366 and #1391 merged together: 438 of 439 suites. `browser-env` failed because the container has a different Playwright version. This was before the migration was renumbered.
- Full runner list on #1408, which includes #1366 and #1391: 435 of 439. `claims` and `build-isolation` failed on page wording and pass after the fix. `changelog` failed until #1362. `browser-env` is the container again.
- Independent Python references, with frozen cases: `scripts/oracle/performance_oracle.py` (#1381) and `scripts/oracle/capacity_oracle.py` (#1389).

## Known limits, not fixed

- `consumeQuota` in `worker/lib/tiers.js` reads and then writes. Simultaneous requests can pass a daily limit.
- `portfolio-usage-residual` T14 (repeated delivery of one callback) fails on `main`.

## Next tasks

1. After #1366 merges, merge `main` into #1391, then #1408, and check CI.
2. Runner lines requested on #200: `portfolio-risk-v1`, `stress-lab`, and a workflow step for `stress-lab-browser` with a `stress_lab: true` build.
3. When #110 and #113 settle the share rule, write the job that stores look-through runs. The routes and page then have data.
