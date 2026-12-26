# Data plane and network qualification: S03N handoff

Session `DFS-20261223-S03N`, 2026-12-23. Base `main` @ `89ee1cf5`. Claim: [#200](https://github.com/DeFiScoring/website/issues/200#issuecomment-8012277934).

**Result.** The eight existing pull requests are finished as far as code and synthetic data allow, and one more covers #755. No issue was closed. This session merged nothing, because of the merge hold on `main`. Other merges started at 23:36 UTC. No network, node, provider or paid service was contacted, and nothing was deployed or provisioned.

## Pull requests, in merge order

| Order | PR | Issues | What this session fixed |
|---|---|---|---|
| 1 | [#1384](https://github.com/DeFiScoring/website/pull/1384) | #785, #787, #788, #789 | Only `admitted` admits a network. Backfill refuses pages from two branches. The ingestion outbox can take back a replaced branch and refuses its late work |
| 2 | [#1386](https://github.com/DeFiScoring/website/pull/1386) | #790, #791, #795 | Lending replay refuses a falling index, stale inputs, eMode and ambiguous order. Morpho rolls back refused actions |
| 3 | [#1390](https://github.com/DeFiScoring/website/pull/1390) | #208, #209, #213, #214, #258, #259 | A slow promotion can no longer undo a newer one |
| 4 | [#1396](https://github.com/DeFiScoring/website/pull/1396) | #785, #793, #832 | A missing plan fee or meter makes the total a lower bound. Part of a GB is no longer dropped |
| 5 | [#1457](https://github.com/DeFiScoring/website/pull/1457) (draft) | #712, #785, #787, #832 | Contains the four above. The activation gate refuses anything missing, future-dated or repeated. Pipeline rehearsal and decision dossier |
| any | [#1382](https://github.com/DeFiScoring/website/pull/1382) | #754 | A withdrawn rating is marked in reconstructions and exports. Ten serving cases recorded from the real routes |
| any | [#1388](https://github.com/DeFiScoring/website/pull/1388) | #146, #148, #201, #529 | Queue peaks in the baseline, skipped and running slots counted apart, source monitor in admin health |
| any | [#1394](https://github.com/DeFiScoring/website/pull/1394) | #147, #197 | A chain that returns to an earlier block, empty replacement blocks and an interrupted reorg are all handled |
| any | [#1469](https://github.com/DeFiScoring/website/pull/1469) | #755 | The write generation reaches the real D1 manifest. Expired evidence is no longer recreated silently after a restore |
| any | [#1491](https://github.com/DeFiScoring/website/pull/1491) | #746 | Readings from one payload stay separate. A copy the service did not use no longer hides the one it used |
| any | [#1492](https://github.com/DeFiScoring/website/pull/1492) | #206, #212, #215 | The production gateway reader matches the simulator on exported data. Tests only |

## Decision dossier

[`ethereum-pilot-dossier.md`](../../decisions/ethereum-pilot-dossier.md) is ready for a reviewer. It is unsigned. The owner's direction is **narrow**: Ethereum stays on fixtures, and Sepolia reads wait for the `test_access` gate. All ten decisions of 2026-12-23 are applied as recorded.

## Every assigned issue

"After merge" means the acceptance passes on the branch and has to be rechecked on `main`.

| Issue | Status | What is left, and who |
|---|---|---|
| #109 | Parent | #144, #146, #147, #148 |
| #114 | Parent | #193, #194, #196, #197, #198, #201, #202, #203 |
| #115 | Parent | Its child issues; host packaging and key storage (owner) |
| #124 | Owner | Which checks CI must require, and the tolerances |
| #144 | Owner | Acceptance passes on `main`; this session confirmed the preview guard (#1385) independently. Scope item 4, scans reading stored observations, needs a decision |
| #146 | Owner | Approve the freshness budgets; every one is still `approved: false` |
| #147 | After merge | #1394, then recheck the list |
| #148 | Dependency | Seven days of deployed job runs |
| #193 | Owner | Accept the data-plane record, still `proposed` |
| #194 | Dependency | `evidence_type` on provider, NFT and protocol responses, after #1400 moves those handlers |
| #196 | Owner | Fixed on `main` (#1403): no price is stored without evidence. The production bucket is an owner action |
| #197 | Owner | A published cutoff for the late flag, and a source for a real adapter. Code in #1394 |
| #198 | Owner | Which record is authoritative for the served cohort, and the stale budget |
| #201 | Owner | The trigger, source credentials and where notices go. The admin view is in #1388 |
| #202 | Open by design | A register that stays open until activation |
| #203 | Owner | The isolated environment (#80) and expected monthly reads |
| #206 | After merge | Parity with the managed gateway reader is in #1492 |
| #207 | Dependency | The privately reported finding |
| #208 | Owner | An approved policy row for each active chain. Code in #1390 |
| #209 | Dependency | A public route that reads through the node pipeline. Code in #1390 |
| #211 | Owner | The first non-EVM network, and its licence review |
| #212 | After merge | #1492 |
| #213 | Dependency | The private finding, a binding (#193) and a route |
| #214 | After merge | #1390 |
| #215 | Dependency | A registered model version (#112), and a public response and page that show node data (#209). Making the suite required is the owner's. The managed gateway joins outcome 1 in #1492 |
| #257 | After merge | #1396 |
| #258 | After merge | #1390 |
| #259 | After merge | #1390 |
| #529 | Owner | Go-ahead for the import route |
| #531 | Owner | Isolated environment, revocation-ledger bucket, recovery targets, one real restore |
| #712 | Parent | C1 to C12 and #832 |
| #739 | Review | Design is on `main`; its four boxes need a reviewer |
| #746 | After merge | The issue's cases pass on `main`. The independent check found two more defects, fixed in #1491 |
| #753 | Dependency | Design frames, and real telemetry |
| #754 | Owner | A maximum rating age. Also open: Pages routing, withdrawal during a read, design frames. Code in #1382 |
| #755 | Owner | Whether to bind the control object, then wire it and rehearse a remote restore |
| #758 | Owner | Policy values, and measured load from #203 |
| #759 | Dependency | A tabletop exercise with people, and design frames |
| #785 | After merge | D02, D03 and D04 are recorded in #1457. Code in #1384 |
| #786 | Owner | D05, the 15 gates from the private worksheet |
| #787 | Owner | D05 and the Sepolia endpoint, then a live archive-depth run |
| #788 | Owner | D09 for real latency, queue age and CPU; a migration slot for its tables |
| #789 | Owner | D07 for other chains; D09 |
| #790 | Owner | D13 and one approved real position |
| #791 | Owner | The same arithmetic at the admitted deployment |
| #792 | Owner | Licensed incident data and measured delivery times |
| #793 | Owner | A gateway price and usage for the unstated meters |
| #794 | Owner | A real cohort run (D12 keeps it synthetic) |
| #795 | Owner | D13 for one Morpho market and vault |
| #796 | Owner | D13 for each hub, spoke or pool |
| #832 | Owner | A named reviewer signs go, narrow or stop |

## Owner decisions that unblock the most

1. **D05, the 15 Gateway gates.** Until `test_access` passes, the approved Sepolia read can't start, and #787 to #789 can't be measured.
2. **#755, the control object.** Without a binding, a real D1 restore has no fence. It adds one Durable Object class.
3. **#146, freshness budgets.** Approve them after the seven-day baseline in #148.
4. **#198, the authoritative cohort record.** Public reads can't use the last complete cohort until this is chosen.
5. **#754, maximum rating age.** Today a rating stays current until it is replaced or withdrawn.

## Verification

| What | Command | Result |
|---|---|---|
| All nine pull requests merged on `main` @ `89ee1cf5` | `npm test`, run in three parts | 443/443 suites, 28,142 checks |
| All eleven merged on `main` @ `aed0ebd7` | `npm test`, run in two parts | 546/546 suites, 35,924 checks |
| Pipeline rehearsal | `node test/pilot-rehearsal.mjs` | 24/24 |
| Restore drill on local `workerd` | `node test/workerd-recovery-fence.mjs` | 59/59 |
| Admin health in Chromium | `node test/admin-health-ui.mjs` | 16/16 |
| Lending arithmetic against separate Python code | `node test/lending-pilot.mjs` | 152/152 |
| Guards removed one at a time (activation gate, qualification record, outbox) | by hand | 12 of 12 made a test fail |

Earlier passes over the combination found seven suites failing because of this session's own changes. All seven are fixed.

| Branch | Commit |
|---|---|
| #1382 | `816703b2` |
| #1384 | `44ab8712` |
| #1386 | `c391e98f` |
| #1388 | `6214512a` |
| #1390 | `dc8e8d44` |
| #1394 | `53199c41` |
| #1396 | `41638d9d` |
| #1469 | `62896ec3` |
| #1491 | `b27fde2f` |
| #1492 | `030dad84` |
| #1457 | the commit that adds this file |

Synthetic data only. Hosted latency, CPU, queue age, restore time and gateway limits are not measured.

## Next

1. When the hold on `main` ends, the integrator merges in the order above. Pull requests 1 to 4 can land first, or #1457 alone, which contains them.
2. Register `workerd-recovery-fence` and `pilot-rehearsal` in `test/run.mjs`. Both are requested on #200.
3. Recheck #147, #206, #212, #746, #785, #214, #257, #258 and #259 on `main`, then close each with that evidence.
