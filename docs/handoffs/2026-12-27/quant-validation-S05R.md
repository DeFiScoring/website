# Handoff: risk model and independent validation (2026-12-27)

Session `DFS-20261227-S05R`. Base: `main` `79c4a56f`. Nothing was merged, deployed or turned on. No issue was closed and no model approved. All data is synthetic. It continues the [handoff of 26 December](../2026-12-26/quant-validation-S05Q.md).

## Pull requests

| PR | What it does |
| --- | --- |
| [#1818](https://github.com/DeFiScoring/website/pull/1818) | Every figure in the comparison and evidence responses says what it measures (#174). Migration notes for `POST /api/health-score` are complete (#180). Peer rows show a critical condition (#525). The owner's acceptance of the legal-advice risk is recorded (#527). |
| [#1822](https://github.com/DeFiScoring/website/pull/1822) | Typed network facts: control of block production, finality, halts and settlement paths. No score (#514). |
| [#1827](https://github.com/DeFiScoring/website/pull/1827) | Longer NFT wash circles, source inputs for the NFT and derivative classes, and a reference for the other real-world asset figures (#192, #182, #190). |
| [#1831](https://github.com/DeFiScoring/website/pull/1831) | Second check of the study mapping, and review packets (#821). |

None adds a migration, and their order does not matter.

**Known failures on `main`, not from these pull requests:** `closure-register` (its page is out of date) and `wiring-report` (`worker/lib/observations.js` must leave the unwired list). #1776, #1794, #1808 and #1817 touch those files.

## Closure audits

| Issue | Result | What closes it |
| --- | --- | --- |
| #180 | Everything is built once #1818 is on `main` | Check each criterion there, then close |
| #527 | All six criteria are met once #1818 is on `main`. They ask for a decision, not for a named validator. | Check on `main`, then close. The appointment stays open under #526. |
| #514 | All six criteria are met once #1822 is on `main`. No network has live observations yet. | Check on `main`, then close. Live data needs #195 and #202. |
| #174 | Built once #1818 is on `main` | Review by risk research and product |
| #525 | Built once #1818 is on `main` | People review the list of conditions |
| #821 | 141 lead issues checked a second time, no wrong link | A person confirms them and settles 52 more: [review packet](../../validation/study-review-packet.md) |

## Model governance

- #1585 (which contains #1571) and #1665 still work together on this base. Two files conflict: `docs/contract-index.json` and `_changelog/185-role-name-guards.md`. How to resolve them, and the test results, are in [roles-and-people.md](../../models/roles-and-people.md).
- Both wait for the migration hold on #200. Merge #1585 first, then #1665.
- A rollback restores an older version without checking that its validation is still current. One role alone can end an override, which can loosen a rating. Both need an owner decision, and nothing in the Worker uses either yet.

## Other issues

For the issues not named here, the table of 26 December still holds; `main` has no newer quantitative change. Three rows move:

| Issue | Now |
| --- | --- |
| #514 | Method, contract and reference in #1822. Left for live use, outside its criteria: dated observations from sources with reviewed terms (#195), an age limit, a separate reviewer, and the node factors in #202 |
| #191, #192 | Source inputs listed. Left: licences, freshness budgets, collectors, thresholds and sign-off |
| #190 | All figures have an independent reference. Left: as before |

What each class still needs is in `docs/validation/class-evidence/2026-12-27-readiness.md` (with #1827).

## Decisions for the owner

1. Who is the independent validator? They must be a separate person (#527).
2. When does the governance cutover start, and does a person check gate artifacts (#526)?
3. What happens when a validation expires or fails, also after a rollback?
4. Who may end an override early?
5. How much notice does `/api/v1` give before a breaking change, and when is `POST /api/health-score` removed?
6. Which price and depth sources are licensed, and how old may their data be (#195, #146)?
7. Should the stablecoin class read redemption by amount and time from `reserve-ladder.js` (#189)?
8. When does the migration hold end (#200)?

## Next steps

1. After #1818 and #1822 merge, check #180, #527 and #514 on `main` and close them.
2. Start experiment 1 of the review packet. It needs one reviewer and no data.
3. After the hold ends, merge #1585 and #1665 in that order.
