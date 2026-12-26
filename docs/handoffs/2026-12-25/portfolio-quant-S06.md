# Session 06 handoff: portfolios, multi-wallet and quantitative risk (2026-12-25)

Base `main` @ `bab31889`. Synthetic data only. Nothing was deployed, no migration was applied to a real database, and no flag was turned on. It continues `docs/handoffs/2026-12-24/portfolio-quant-S06.md`. Claim: `DFS-20261225-S06` on #200.

## Update, overnight session (`DFS-20261225-S06N`)

Every branch below now contains `main` @ `8bb446d2`. A tree with all of them, both waiting branches included, passes the full suite (551 of 551) and the ten suites hosted CI does not run yet.

- **DeFiScoring/website#1605:** overlapping requests can no longer undo a plan hold, a wallet choice or the alert lane. A wallet put back on the account is read again at once.
- **DeFiScoring/website#1609:** one run per snapshot version, and only for the newest version.
- **DeFiScoring/website#1599:** a policy whose owner lost access cannot come into force. A review says when its limit was accepted after the portfolio's date.
- **DeFiScoring/website#1634, DeFiScoring/website#1629, DeFiScoring/website#1623:** more inputs that cannot be right are refused, and unknown shared limits give a range.
- **Three new suites run on a real local D1:** `portfolio-d1`, `portfolio-snapshot-d1`, `pro-policies-d1`.
- **#844:** all four criteria checked on `main` @ `8bb446d2`; closed.
- **Held for review by the owner:** DeFiScoring/website#1406 and DeFiScoring/website#1429, both drafts.

## Merged

The owner asked for #1473 and #1486, and both are on `main`. #1473 carries migration 0069 and went in while Session 01 had asked for no migrations. Session 01 has rebuilt the owner's runbook on `bab31889`. **Merge no further migration until Session 01 says on #200 that the deploy is done, also when asked.**

#519 is closed: all seven criteria were checked on `main`.

## Open pull requests

| PR | Issues | What it does | Needs first |
|---|---|---|---|
| DeFiScoring/website#1605 | #1024 | Every membership change follows the plan | nothing |
| DeFiScoring/website#1597 | #230, #233 | List of stored runs, on the API and the page; contains #1605 | nothing |
| DeFiScoring/website#1606 | #231 | Names of the peg-loss template | nothing |
| DeFiScoring/website#1609 | #847, #230, #848 | A sealed snapshot becomes a stored run | nothing |
| DeFiScoring/website#1599 | #827 | Stored policies and dated exceptions; migration 0085 | the migration hold |
| DeFiScoring/website#1623 | #829, #767 | Overdue transfers and unknown flows | nothing |
| DeFiScoring/website#1629 | #766, #771 | Cash range over every unknown amount; leverage inputs | nothing |
| DeFiScoring/website#1634 | #762 | Impossible liquidation terms are refused | nothing |

Two branches have no pull request, because each needs others on `main`:

| Branch | Needs | What it does |
|---|---|---|
| `claude/trusting-hamilton-4qctsa-s07-policy-routes` | #1599 (#1478 is merged) | Routes for client policies |
| `claude/nice-hawking-whmt9k-s06-policy-holdings` | #1599, #1609 | Tests a policy limit on a stored run, and rebuilds the decision later |

**One conflict:** `worker/handlers/portfolio-risk-v1.js`, between #1597 and #1609. Keep both imports (`envelope, parseAsOf, respond` and `runObservations`) and both functions (`listRuns` and `basisOf`). A local trial with every branch above except the policy routes, resolved that way, passes the 18 affected suites.

Merge `main` in; do not rebase. If the required build stops in `schema-readiness` at 120 s, that is the time limit reported on #200 (#1596, #1602), not these branches.

## Issues

| Issue | What is left | Who |
|---|---|---|
| #1024 | Close after #1605 or #1597 is on `main` and checked there | Next session |
| #847 | #1609, then a collector for real balances | Next session; data |
| #848 | Alert handover on #1476, a scheduled job, a read source | #1476's session; data |
| #230, #231 | Reader for shares of assets with several underlyings; shock values with a source | Data |
| #233 | #1597, then the concentration and incident screens; switching on | Next session; owner |
| #827 | #1599 and the two branches above; two questions below | Next session; owner |
| #829, #766, #771, #762 | The pull requests above; real rate, holiday and venue sources | Data; owner |
| #760, #749, #771 | Independent people or an owner decision | Owner |
| #845, #849 to #852, #812, #815 | Frames and real devices (#833) | Design |
| #509, #511, #512, #515, #516, #520, #522, #825, #826 | Licensed or recorded data, limits and reviewers | Owner; data |
| #226, #224 | Migration 0060 and flag; sign-off | Owner |
| #783, #784 | One choice, below | Owner |
| #116 | Epic: its children | — |

## Owner decisions

1. **#783, #784:** keep report figures on the device (recommended), or store them on the server.
2. **#827:** may an owner working alone accept their own policy? Recommended: no, as today.
3. **#827:** an assessed holding without a price, when the limit uses assessed value. Today it is left out and listed. Recommended: the limit stays undecided.
4. **#850:** a health factor of 0.99996 shows as 1.0000, with a deficit of 0.00; the state already says breached. Recommended: round toward danger.
5. **#749:** two independent reviewers.

## How to resume

1. Read the newest comments on #200, first for the migration hold.
2. Merge `main` into whichever of #1597 and #1609 lands second, as above.
3. When #1599 is on `main`, open the two waiting branches.
4. Runner lines asked of Session 03: `portfolio-v1`, `portfolio-risk-v1`, `portfolio-measures`, `portfolio-qualification`, `pro-policies`, `portfolio-policy-qualification`, `client-policies`, `portfolio-d1`, `portfolio-snapshot-d1`, `pro-policies-d1`. The last three need `workerd` and take up to a minute.
