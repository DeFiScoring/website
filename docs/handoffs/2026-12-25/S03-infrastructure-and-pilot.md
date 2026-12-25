# Session 03 handoff: infrastructure, node controller and the lending pilot (2026-12-25)

Session `DFS-20261225-S03`. Follows the [24 December handoff](../2026-12-24/S03-data-infrastructure.md) and is checked against `main` at `bab31889`. Synthetic data only. This session merged and deployed nothing, activated no source and spent nothing.

## Pull requests

| Open PR | What it does | Merge after |
|---|---|---|
| #1537 | Conflict report for open pull requests; registers suites that never ran | nothing |
| #1548 | Overlapping ingestion runs store an observation once | nothing |
| #1557 | Market ingestion writes through the evidence store | #1548 |
| #1503 (Session 04) | Cost of each ingestion run | the `schema-readiness` time limit (#1596 or #1602) |
| #1631 | Backfill outcome and cost are truthful; fault injection on local D1 | #1548, #1557, #1503 |
| #1577 | Protocol scoring names its evidence type | nothing |
| #1633 | NFT floors named as listed asks; comprehension suite runs in CI | nothing |
| #1457, #1531 (Session 08) | Owner decisions; pilot qualification | nothing, then #1457 |
| #1630 | Contradictory records refused; finality kept across a restart; liquidation boundary | #1531 |
| #1591, #1594 (Session 08) | Durable replica state (0083); operator notices (0084) | the migration hold on #200 |
| #1632 | Faults found in both, and in the gate and manifest checks on `main` (0086) | #1591, #1594 and the hold |

The next free migration slot is 0087.

## Issues

"Code done" means that no code is left in this session's scope. The issue stays open for the reason given.

| Issue | State | What is needed | Who |
|---|---|---|---|
| #109, #114 | Parent epics | Their child issues | |
| #115, #215 | Partly met | The acceptance gaps recorded on each issue | Session 03 |
| #124 | Code done | Which checks CI requires, and the tolerances | Owner |
| #144 | #1548, #1631 | The merges, and a decision to move scope item 4 to its own issue | Owner |
| #146 | Code done | Approval of the freshness budgets | Owner |
| #148 | Code done | Seven days of deployed runs | Owner |
| #193 | Code done | Acceptance of the data-plane record | Owner |
| #194 | #1577, #1633 | Both merged, then close | Owner merges |
| #196 | #1557 | A production bucket; the count on real rows | Owner |
| #197 | #1548 | The published cutoff for late data; one real source | Owner |
| #198 | Code done | Which record is authoritative, and the stale budget | Owner |
| #201 | Code done | Trigger, credentials and notice channel | Owner |
| #202 | Open by design | Reviews at M1, M2 and M3 | Owner |
| #203 | Harness on `main` | An isolated environment (#80); expected monthly reads | Owner |
| #207, #213 | Reference code done | The limits to confirm | Owner |
| #208 | #1531, #1630 | Policies for other chains are deferred | |
| #209 | Partly met | D1 storage, admin section, handler wiring, health-aware routing | Session 03 |
| #211 | Deferred | | Owner |
| #212 | Slice done | A real endpoint | Owner |
| #214 | #1594, #1632 | Routes behind step-up; #1590; who receives notices | Session 08; owner |
| #257 | #1591, #1632 | An approved environment outside production | Owner |
| #259 | #1591, #1632 | Operator drain and failback routes; live sessions. May a completed drain serve again without failback evidence? | Session 08; owner |
| #529 | Code done | Permission to open the import route | Owner |
| #531 | Code done | Isolated environment, revocation bucket, recovery targets | Owner |
| #712, #832 | Not decidable yet | See the pilot section | Owner; independent reviewer |
| #739 | On `main` | Design frames | Design |
| #753 | On `main` | Design frames; missed runs on the admin page | Design; Session 03 |
| #754 | On `main` | The maximum age of a rating; design frames | Owner; design |
| #755 | On `main` | Bind the control object; put the fence on publication; one fence library instead of two | Owner; Session 03 |
| #758 | On `main` | Policy values; measured load | Owner |
| #759 | On `main` | Call `evaluateJourney()` in the release evidence check; an exercise with people | Session 03; owner |
| #785 | D02 to D04 answered | The other decisions | Owner |
| #786 | Checks done, #1630 | The 15 gate answers | Owner |
| #787 | Local only | The Sepolia endpoint and credential | Owner |
| #788 | Queue retries in #1531, #1630 | An isolated Cloudflare environment | Owner |
| #789 | Restart and reorg recovery in #1630 | Measured timings on that environment | Owner |
| #790 | Position and liquidation boundary in #1630 | eMode, isolation mode, stable debt, rounding of 3.1 and later; D13 | Session 03; owner |
| #791 | On #1531 | Show the stored revision on the report | Session 03 |
| #792 | Synthetic only | Recorded history under a licence | Owner |
| #793 | 9 of 21 meters priced | A gateway price | Owner |
| #794 | Synthetic only | A live source | Owner |
| #795, #796 | Refusals in #1531, #1630 | Evidence for each deployment, hub, spoke and hook | Owner |

## The pilot (#712, #832)

- The owner's direction is *narrow*. It is not a signature, and the record stays `not_yet_decidable`.
- Ethereum is a candidate. 24 networks are blocked. No network is admitted.
- The [dossier](../../decisions/ethereum-pilot-dossier.md) lists what each level of proof needs. The table that separates the levels arrives with #1630.

## Test results

| What was tested | Result |
|---|---|
| #1630, #1631, #1632 and #1633 merged together, full suite | 554 of 556 suites, 37,993 of 37,998 checks. The two failures (`migrations-order`, `universe-change-route`) were in this session's changes and are fixed; both pass on the merged tree. The full suite was not repeated |
| `lending-fail-closed` | 42 of 42 |
| `workerd-backfill-recovery` | 19 of 19 on local D1 |
| `node-controller-guards` | 49 of 49, on `node:sqlite` and local D1 |

No result here comes from a live chain, a hosted Cloudflare environment or a real node.

## Next tasks

1. Close #194 when #1577 and #1633 are on `main`.
2. #759: call `evaluateJourney()` from the release evidence check.
3. #755: one fence library, and the fence on publication.
4. #790: eMode, isolation mode, stable debt and newer rounding, on fixtures.
5. #209: D1 storage for endpoint health, then the admin section.
