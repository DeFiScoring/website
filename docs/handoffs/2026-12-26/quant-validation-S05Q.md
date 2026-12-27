# Handoff: quantitative risk model and validation (2026-12-26)

Session `DFS-20261226-S05Q`. State at `main` `b3789ab9`. Nothing was merged, deployed or turned on. No issue was closed and no model approved. All data is synthetic.

## Pull requests

| PR | What it does |
| --- | --- |
| [#1754](https://github.com/DeFiScoring/website/pull/1754) | Every study in the evidence register has its issues (#821). 141 of 193 have a lead issue; 52 wait for a person. |
| [#1758](https://github.com/DeFiScoring/website/pull/1758) | A reviewer's minimum severity always reaches the published rating (#525, #184). Touches `snapshot.js`, as #1571 and #1585 do. |
| [#1759](https://github.com/DeFiScoring/website/pull/1759) | Vault, staking, liquidity and bridge ledgers match an independent reference, with corrections. |
| [#1761](https://github.com/DeFiScoring/website/pull/1761) | One definition for each of eleven risk measures, checked against the code (#174). |
| [#1765](https://github.com/DeFiScoring/website/pull/1765) | A second role is not a second person; owner packet for #527; how #1585 and #1665 fit together. |

None adds a migration. They change different files, so their order does not matter. The class report is [2026-12-26.md](../../validation/class-evidence/2026-12-26.md).

## Faults found

- A minimum severity of 80 could be published as "High", or as low as 10, by hysteresis, a missing dimension or a weighted mean.
- A bridge credit stayed usable after its source was reverted.
- A staking penalty with an unreadable date was left out, and the recovery was too high.
- A vault paid out more than it had left after a loss.
- A liquidity position read twice was added twice.
- `independent-validation.md` still allowed review by a second role, against the owner's decision of 23 December.

None of them reached a public value. No class publishes, and nothing outside the tests uses the four ledgers.

Checked and left unchanged: exit cost, expected shortfall, the liquidation cascade, stress propagation, the cash allocator and the class evaluators.

## Issues

All 57 are open. "Built" means that this session found nothing left to build without the thing named. Rows marked † carry the disposition of the S05 and S06 handoffs of 25 and 26 December and were not checked criterion by criterion again.

| Issue | State | What remains |
| --- | --- | --- |
| #112, #113, #118, #546 | Epics | Their children |
| #83 † | Blocked | #119, #222, #236, #240 |
| #174 | Built with #1761 | Review by risk research and product |
| #176 | Built | Live models registered in production (#82) |
| #177 † | Partial | Second source for the Morpho lookup; reviews by a person |
| #178 | Built with #1758 | Onboarding thresholds with an effective date |
| #180 † | Partial | 180 days' notice for the old route |
| #182 | Owner | A licensed source (#195), a freshness budget (#146) |
| #183 | Blocked | #182; then a reconstruction by a person |
| #184 | Built with #1758 | A ruling on the source registry |
| #185, #186 | Built, except #1585 and #1665 | The migration hold; first-version and rollback rules; sign-offs |
| #187 to #192 | Draft, withheld | Thresholds, licences, budgets, sign-off. #189 also needs three decisions: redemption ladder, reserve composition, freeze severity |
| #246 † | Built | Control-plane evidence (#236); who may waive a gate |
| #248, #249, #250, #251 † | Built on synthetic data | Archived real data, minimum counts, two reviewers, a tolerance |
| #252 † | Partial | A first snapshot |
| #253 † | Owner | Choice of peers, legal view, two raters |
| #254 † | Owner | A measured production baseline |
| #505 † | Built | Reviewer sign-off |
| #506, #507 † | Held | #1406 |
| #509, #511, #516, #520 † | Reference built | Recorded data; entry conditions. No method is adopted |
| #514 † | Partial | First-party factors listed in #202 |
| #515, #522 † | Built | Reserve and depth data; limits |
| #523 † | Owner | Retiring the browser scores |
| #525 | Built with #1758 | Review of the condition vocabulary by people |
| #526 | Built | A validator, then the cutover |
| #527 | Owner | Five items in the packet (#1765) |
| #528 † | Owner | Data residency and spending limit |
| #580 † | Owner | The pilot export |
| #760, #771 † | Built | Data and an independent reviewer |
| #772 † | Owner | A real cohort (#748) and a signature |
| #773 † | Synthetic only | Real alert history will not be studied (owner decision) |
| #790 † | Partial | Eligibility, eMode, isolation mode and stable debt were not recorded; needs a new recorded read |
| #791 † | Partial | A stored revision in the personal report, after a source is admitted; a redacted record |
| #792 † | Blocked | Recorded data |
| #794, #795 † | Owner | Admission decisions D12 and D13 |
| #821 | Built with #1754 | A person confirms the mapping and chooses 52 lead issues |
| #824 † | Reviewer | 18 cut-offs |
| #826 † | Reviewer | An independent reviewer |

Model training and runtime work belongs to `DeFiScoring/model`. Nothing was duplicated or changed there.

## What people have to decide

1. **Owner:** appoint a validator, then record the cutover. Every class waits for this.
2. **Owner:** is going without legal advice an accepted risk? Two documents disagree.
3. **Owner:** license one price and depth source (#195) and set its freshness budget (#146). Nothing can be measured before that.
4. **Risk research:** confirm the study map (#821) and the measure definitions (#174).
5. **Two people:** label outcome events (#249).
6. **Owner:** end the migration hold (#82), so that #1406, #1429, #1571, #1585 and #1665 can go in, in that order.

## Next tasks for an agent

1. Bring the five pull requests to green and answer their reviews.
2. After the hold: extend the person check to gate artifacts, if the owner agrees (#1765, item 4).
3. When depth data is licensed: measure severities and thresholds, and bring them to a person as a proposal.
