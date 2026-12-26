# Session 03 handoff: ingestion, recovery fence, nodes and lending (2026-12-26)

Session `DFS-20261226-S03`, checked against `main` at `2db14310`. Synthetic data only: nothing was deployed, bound, activated or bought. No result here comes from a live chain, a hosted environment or a real node.

## Pull requests

| PR | What it does | Merge |
|---|---|---|
| #1704 | The snapshot job runs in the schedule, switched off. Closes #165 | Any time |
| #1660 | A late response, also from an older or restored run, cannot replace a newer correction (#162) | Any time |
| #1655 | One recovery fence, required at publication; conflict with #1601 resolved (#755) | Any time |
| #1668 | Morpho model against the v1.0.0 contract (#795) | Any time. Carries #1604 |
| #1679 | Aave rules by contract version, 3.0 to 3.7 (#790) | Any time. Carries #1604 |
| #1672 | Evidence tool and owner decisions E1 to E9 | Any time |
| #1707 | The database write tests the recovery generation (#755). Migration 0090 | After the hold and #1655 |
| #1676 | Replica controller and notices. Migrations 0083, 0084, 0086. Carries #1591, #1594, #1632 | After the hold **and** the failback decision |
| #1667 | Stored endpoint health. Migration 0089 | After the hold |
| #1711 | The controller, gate and notices as Worker code | After #1676 |
| #1713 | Scheduled probe, durable window, routing on health | After #1711 and #1667 |

- **Close without merging** once their carriers are in: #1604; #1591, #1594 and #1632.
- **One conflict:** `docs/contract-index.json` between the migrations. Keep all entries.
- "Any time" still means outside the window between the merge of `release/d1-evidence.json` and the finished deploy.
- The next free migration slot is 0091.

## Phases

| Phase | State |
|---|---|
| 1. Ingestion | #1548, #1557, #1503, #1631, #1577 and #1633 are on `main`. #194 and #162 are closed, and each criterion was checked there. #1660 is left |
| 2. Recovery fence | Code complete in #1655 and #1707. Stale generations, two recoveries at once, an interrupted publication and reads while closed are tested on local D1 and Durable Objects |
| 3. Nodes | Code complete in #1676, #1711, #1667 and #1713. Nothing is bound |
| 4. Lending | #1457, #1531 and #1630 are on `main`. #1668 and #1679 are left. All evidence is synthetic and says so; no market is admitted |
| 5. Operations | Ten topics: nine wait for an owner decision, one for a recorded week. None has deployed evidence |

## Owner decisions

1. **Failback, before 0083 merges:** may a drained replica serve again without a verified block hash? Card: `docs/decisions/replica-failback-259.md` in #1676. Recommended: option 3, the controller checks it. Also: does a cancelled drain follow the same rule, and how old may the evidence be?
2. **Migrations:** the request on #82. It releases the hold.
3. **E1 to E9** in #1672, and whether the ceiling is $50 a month or zero.
4. **Routing on health (#209):** start the probe or not, `allow_unknown` or `refuse_unknown`, thresholds, retention.

## Issues

| Issues | Now | Still needed |
|---|---|---|
| #194 | Closed, verified | |
| #144 | Done in code | The owner agrees that scope item 4 moves to its own issue |
| #146, #148 | Done in code | One recorded week, then E1 |
| #197 | Done in code | E2 |
| #201 | Done in code | E3 |
| #109, #114, #193, #196, #203 | Partial | E4 to E7 |
| #531, #755 | Fence done in pull requests | E8 and E9, then a restore rehearsal in an isolated environment |
| #124, #198, #202, #529, #754, #758 | Code done or nearly | Required checks and tolerances; authoritative cohort; milestone reviews; go-ahead for the import route; a maximum rating age; policy values |
| #207, #212, #213 | Built against the simulator | Security triage of one private finding, then acceptance of the design |
| #208, #211 | Partial | Approved finality rows; non-EVM is deferred by the owner |
| #209, #214, #257, #259 | In pull requests | The merges, the decisions above, who gets notices, and an environment outside production |
| #115, #215 | Partial | See below |
| #739, #753, #759 | Code on `main` | Design frames; a tabletop with a responder |
| #785 to #796, #712, #832 | Pilot on synthetic data | Admission of a source (D13), a licence for recorded data, an independent reviewer. The decision reads `not_yet_decidable` |

**#215, correction to the last handoff.** It lists the public `stale` marker as the next task. No public value comes from a node, so a marker would have nothing real to show. It has to come with the first public response built on chain data, which needs an admitted source. Rankings already say `stale` by snapshot age.

Ethereum is a candidate only. The 24 other networks are blocked, and none is admitted.

## Tests

| What | Result |
|---|---|
| #1704, #1655, #1660, #1668, #1679 and #1672 together on `main` at `033cc8bb` | 603 of 603 suites, 41,917 checks |
| All eleven above together on `main` at `2db14310` | 606 of 606 suites, 42,244 checks |

Browser suites that CI runs as separate steps were not run on these trees.

## Next tasks

1. Merge the six "any time" pull requests once the owner agrees and CI is green. Then verify and close #165.
2. After the failback answer, change 0083 and the drain states before #1676 merges.
3. When the hold ends: #1676, #1667, #1707, #1711, #1713.
4. Record one week of the health baseline and check it with `scripts/verification/operational-evidence.mjs --baseline FILE`.
