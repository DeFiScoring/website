# Handoff: public research, asset registry and interface (`DFS-20261224-S04`)

Written 2026-12-24, updated 10:30 UTC against `main` at `bb2d4cc4` (#1456 is merged). Nothing here was merged, deployed or switched on by this
session. All evidence is local and synthetic. Browser results come from emulated engines, not from
devices, assistive technology or people.

## Pull requests

All are open. Those marked "after" contain the named one.

| PR | Head | Issue | What | Order |
|---|---|---|---|---|
| #1453 | `47033ae2` | closes #533 | Palette B, approved by the owner | take first |
| #1505 | `18e54379` | #157, #166, #114 | Public reads stop scanning the schema; one asset 2,195 → 20 rows | early |
| #1466 | `41706dc3` | #161, #165, #171 | One rank per asset, real-world assets apart | free |
| #1471 | `6c806a92` | #164 | A wrapped token counts only when its original does | free |
| #1496 | `eed0e8fa` | #161, #167, #169, #170 | The ranking rules as a page | after #1471 |
| #1501 | `32fecc4c` | #172 | NFT rows show executed sales and standing bids | after #1496 |
| #1502 | `db7bd5bc` | #171 | Two real-world asset cohorts at issuer NAV | after #1501 |
| #1495 | `cd1e5d3f` | #167 | Coverage stored with each published snapshot | free |
| #1503 | `1294fc5e` | closes #162 | Ingestion subjects from the registry, cost record per run | free |
| #1506 | `326fb5ae` | #154 | Crosswalk reconciliation job, off | free |
| #1507 | `a780ee5f` | #153 | Inclusion decision job, off | after #1506 |
| #1508 | `17c72098` | #170 | `RANKING_CURRENT_SNAPSHOTS` rolls a ranking back | free |
| #1374 | `b937d16e` | #156 | Protocol score states its registry subject | free |
| #1387 | `6e44fe7b` | #217 | Research pages read the API as served | free |
| #1412 | `9423d226` | #139, #217 | Tablet and narrow layouts, touch targets | free |
| #1479 | `b397eb5d` | #171 | Research pages list real-world assets apart | after #1387 and #1466 |
| #1512 | `947b33b4` | #217 | Chain filter on the asset index; every list can be a saved view | after #1479 |
| #1420 | `c950b91c` | #140 | Focused footer links stay on screen in Firefox | free |
| #1392 | `071bc33f` | #820 | Trust page says what is known | free |
| #1497 | `6eaa898a` | #220 | Watched wallets: scale, date and method | free |
| #1499 | `02b969a7` | #216 | Journey contract with testable rules | free |
| #1498 | `89728d40` | #716, #717, #718, #722, #728 | Prototype pass 5 fixes | free |
| #1510 | `e06f9973` | #718 | Prototype route map and address state | after #1498 |
| #1511 | `d4fabbce` | #741 | Design register lists entries with missing states | free |

Closed without merging: #1405 (now in #1387), #1425 (now in #1392) and #1443 (now in #1412). Merged
earlier: #1421, #1423, #1424, #1426 and #1427.

## Requests for the integrator (#200)

1. In the `17 3 * * *` branch of `worker/index.js`, in this order, with a `JOB_CATALOG` entry each:
   `track("reconcile-registry", (run) => runRegistryReconciliation(env, { run }));` (#1506), then
   `track("evaluate-inclusion", (run) => runInclusionEvaluation(env, { run }));` (#1507).
   Both record `skipped` until their variables are set.
2. Register `cohort-reconstruction` and `deployment-chains` in `test/run.mjs`.
3. Add a workflow step for `test/prototype-713-a11y.cjs`.
4. `cohort-assembly.js`: when #1471 meets #1488, keep `COHORT_ASSEMBLY_VERSION` 1.2.0 and add
   `...backing(e)` to each listed leg (agreed with the registry session).

5. #1502 and #1512 both change `test/fixtures/v1-payloads/rankings.json`. Take either side, then run
   `node test/v1-payloads.mjs --update`.

This session holds no migration slot.

## Tests

`main` at `bb2d4cc4` merged locally with every head in the table above, then:

- `npm test`: **545 of 546 suites, 35,819 of 35,820 checks.** The one failure is `risk-pro-prototype`
  63/64, which fails only in a checkout with a symlinked `node_modules`.
- In emulated Chromium with the research pages switched on, all passing: `research-index-a11y` 173,
  `research-live-a11y` 475, `research-asset-a11y` 186, `research-compare-a11y` 165, `research-export-a11y`
  45, `research-rating-a11y` 117, `research-journey-a11y` 63, `research-axe-a11y` 50, `saved-views-a11y`
  135, `asset-watchlist-a11y` 115, `navigation-a11y` 158, `onboarding-a11y` 103.
- `perf-baseline`: the asset index is within its budget. Two other pages (home, asset detail) go over
  only in the container used here; both passed in CI on #1479 and #1512.

**CI:** the heads above contain the expired-date fix (#1513). Their runs started about 10:30 UTC. A re-run of
an older run tests the old `main`, so it cannot turn green. #1412, #1420 and #1453 were already green.

## Issues

**Closed on the evidence of `main`:** #159, #160, #168, #137 (the owner accepted `aria-expanded` without a real screen reader test).

**Close when the pull request is on `main`:**

| Issue | Needs |
|---|---|
| #533 | #1453 |
| #162 | #1503 |
| #154 | #1506 and its scheduled line |
| #165 | #1466. Check first that a capitalization rounding to 0.000000 should still rank |
| #828 | Its three checks pass. The owner's decision D9 on wording comes first |

**Engineering left**

| Issue | What |
|---|---|
| #153 | NFT collections stay `pending`: they need their own evidence rules (#172) |
| #158 | A steward route for corrections, after #117 |
| #166 | The read-limit line in the router, once the limit is chosen |
| #169 | The snapshot header does not cite the selection version. It needs a nullable `selection_version` column on `rank_snapshots` (0077 was the next free slot), the same column in the frozen-snapshot trigger and the hashed header, and one line in `cohort-assembly.js`, which the registry session holds |
| #535 | `portfolio-analysis.js` still has its own money and percent formatting. Session 02 holds that file |
| #140 | Three engines in CI after #1420, then the support statement |
| #217 to #220 | Override events in the fixtures; the incident page's rating label; timeline, peers, compare and methodology-change routes are not served |
| #741 | 57 of 203 design entries lack a recorded way back, empty, failure or recovery state |
| #820 | Server-side health of price feeds and scoring; hiding current scores when a feed stops |
| #809 | A caller for the sample portfolio; linked frames (#833) |

**Epics #108, #110 and #111 stay open.** Their child gates are not met.

## Owner decisions

1. Licensed price and supply sources, and their redistribution class (#162, #169, #170, #222). Nothing can be ranked without them.
2. `research_entry`: when the research pages become visible (#136, #217).
3. Copy review of the inclusion policy, corrections, API and ranking-rules pages (#153, #157, #166, #167).
4. The public read limit (#157, #166).
5. (Settled: #137 is accepted and closed.)
6. The ten report area names (#536). The owner said they will send them.
7. Real-world assets: the "represented" boundary, the NAV source and its age limit (#171).
8. NFT floor budget and gates (#172).
9. `/trust/` text and its footer link (#541, #741, #820).
10. The outstanding #705 approvals (#149).

**Needs people or outside evidence:** real devices and assistive technology (#140), walkthroughs with
participants (#216, #717, #718, #722), an independent recomputation of the first 25 (#169).

## Next action

The owner ended the merge hold on 2026-12-24. The integrator merges in its planned order, #1453 first of these.
Verify #533 on `main`, then close it. Fix any red check on the heads above.
