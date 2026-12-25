# Node and pilot qualification: second check, S08 handoff

Session `DFS-20261224-S08V`. Base: [#1457](https://github.com/DeFiScoring/website/pull/1457) @ `34d48846`, with `main` @ `bb2d4cc4`. [Claim](https://github.com/DeFiScoring/website/issues/200#issuecomment-8030011802). This adds to the [2026-12-23 handoff](../2026-12-23/S08-node-and-pilot-qualification.md), which has the full table of issues.

Updated 2026-12-25: the issue table, the merge order and the next steps. The 2026-12-23 handoff said #214, #257 and #259 complete on merge; they do not.

**Result.** No network is admitted: Ethereum is candidate-only and 24 networks are blocked. The pilot decision is unsigned (`not_yet_decidable`). The second check found defects in modules that had passed their own tests; they are fixed here. None is wired into a public route, so no published score changes.

Everything ran on synthetic data. No node, Gateway, provider or paid service was contacted.

## What was checked, and how

| Area | Independent check | Result |
|---|---|---|
| Aave V3 position (#790, #791) | Own calculation from the raw fixture events in unbounded integers and exact fractions, in another language | Collateral, debt, average threshold, protocol health factor, exact health factor and exact LTV match for all three accounts |
| Health factor and LTV boundaries (#791) | 12,500 / 8,000 / 80% | 5/4 and 64.00%; -15% gives 17/16; -20% gives 1/1; -25% gives 15/16 |
| Ingest outbox (#788) | 3,000 random runs with crashes, duplicates, forks and lease takeovers, compared with a model | No lost, doubled or stale effect |
| Checkpoint follower (#208, #789) | 2,000 random runs with reorgs, outages and lagging sources | Published reads: no defect. Interactive reads: two defects, fixed |
| HTTPS node adapter (#212) | A node that still knows a replaced block | One defect, fixed |
| Morpho, cohort, alerts, hub, cost model (#792 to #796) | Hand-made impossible and incomplete inputs | Defects fixed, listed in the changelog note |
| Connector, router, enrollment, routing, control plane, decision packet | Read against their contracts | No defect found by reading; no random runs |

The changelog note `_changelog/791-lending-pilot-second-check.md` lists every fix. Each has a test that fails without it.

## What changes for the issues

| Issues | State |
|---|---|
| #204, #206, #210, #258 | Closed. Every acceptance line was checked on `main` |
| #212 | Its acceptance passes on `main`, but the wrong-block defect above is fixed only here. Close after this merges |
| #214 | The library passes. [#1590](https://github.com/DeFiScoring/website/pull/1590) routes its two reads. The change routes and the operator notification wait for the owner ([decision](https://github.com/DeFiScoring/website/issues/214#issuecomment-8067347520)) |
| #257 | One part is left, the reconciliation job. It needs an approved non-production environment (#202) |
| #259 | [#1591](https://github.com/DeFiScoring/website/pull/1591) adds the durable store that #841 left off `main`. Drain and failback routes wait for the same decision as #214, live sessions for #213 |
| #785 | Verify on `main` after #1457 and this merge, then close |
| #794 | Missing residual debt was already kept apart from zero. Now a later liquidation's debt is no longer hidden by an earlier one that left none. The real cohort run still waits for the owner (D12) |
| #207, #213 | The privately reported finding, a Durable Object binding (#193) and a route (#200) |
| #209 | The first public route that reads through the node pipeline |
| #215 | A registered model version (#112) and a public response and page to test |
| #208, #211, #786 to #793, #795, #796, #832 | Owner, as in the 2026-12-23 handoff |
| #739 | A reviewer for its four acceptance boxes |
| #115, #712 | Parents: stay open until their children close |

## Merge order

#1457, then this branch. #1384, #1386, #1390, #1396, #1491 and #1492 are on `main`.

## Open points, not changed

- **Queue retries (#788).** The simulated queue treats `max_retries: 5` as five deliveries in total. Cloudflare may count five retries after the first delivery. Check its documentation before configuring a real queue.
- **Aave reconciliation (#790).** A one-unit rounding difference that was explained at one read is reported as unreconciled at a later read with no operation between. It fails closed, and a test asks for that.

## Next

1. After each merge above, check the acceptance lines on `main` and close what holds.
2. The designated owner decides whether step-up and node change routes may be served (#214). That also unblocks part of #259.
3. The owner's shortest path to a first real measurement is D05 (the 15 Gateway gates), then the approved Sepolia endpoint.
