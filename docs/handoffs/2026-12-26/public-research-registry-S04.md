# Handoff: public research, registry, ranking and UX (`DFS-20261226-S04`)

Written 2026-12-26. The issues were checked against `main` at `033cc8bb`; six pull requests merged after that, and `main` is at `2db14310`. All test data is synthetic. Nothing was deployed and no production setting was touched.

## Tests

| What | Result |
|---|---|
| `main` at `541c5be0`, with #1547, #1553 and #1565 | 600 of 600 suites, 41,531 checks |
| Their suites that the runner leaves out | pass |
| `published-links` on `main` | 30 of 33. Three broken links; #1653 repairs them |
| Before merging: `main` at `033cc8bb` with #1651, #1658, #1675, #1653, #1670 and #1657 merged locally | 599 of 600. The one failure came from a linked `node_modules` folder in the test copy, not from the code |
| `main` at `2db14310`: `build-snapshot`, `rank-snapshot`, `rank-history-replay`, `cohort-reconstruction`, `supply-netting`, `source-eligibility`, `corrections-admin`, `published-links` | all pass |

## Pull requests

**Merged with the owner's approval of that exact list:** #1651, #1658, #1675, #1653, #1670, #1657. No migration and no workflow change.

**New today**

| PR | What | Merge after |
|---|---|---|
| #1701 | Every ranking, history and coverage figure follows the source licence register | any time; #1675 is in |
| #1702 | An older name recorded late no longer blocks later name changes; a race test on a real local D1 | any time; #1651 is in |
| #1706 | Public registry lists are dated, sourced and readable in the past; policy pages list their versions | any time |
| #1709 | A fifth peer in the discovery prototype is refused with a message; closes #728 | any time |
| #1700 | Two Stripe reports handled at once keep the newer state | goes into #1689's branch |

#1701, #1702 and #1706 were merged locally with the six above: no conflict, and the four API suites pass.

**Others' work:** #1689 is reviewed; the result is on the pull request. #1690 is stacked on it, and #1691 conflicts with it in ten files; its author has a merge prepared. #1532 belongs to S10, #1510 to S03. #1544 has a migration and waits for the hold.

## Issues

Closed: #164, #716 and #722 here; #162 and #535 by S03. #728 closes with #1709.

| Issue | What is missing |
|---|---|
| #149 | The owner's approval recorded on #705 |
| #153 | Owner: wording. Integrator: a schedule line for the evaluation job. #1706 |
| #154 | Integrator: a schedule line. Owner: provider licences. A trial period, and a `stale` run state |
| #156 | A person's risk-research review |
| #157, #166 | Owner: a read limit and the wording. #1706, #1701 |
| #158 | Integrator: connect the steward route. Owner: the change to roles. #1702. Class and supply corrections cannot be accepted yet |
| #161 | Owner: licences. Then tolerances, after a measured trial |
| #165 | Integrator: a schedule line for the builder. Everything else is on `main` |
| #167 | Owner: wording. #1701 |
| #169, #170, #171, #172 | Owner: licensed sources and thresholds. A person must recompute the first snapshot |
| #828 | Owner: what to publish when the order is unstable |
| #136, #217, #220 | Owner: switch on public research, its address, and the public changelog |
| #216, #717, #718 | People: walkthroughs, first-click tests, a real phone. #718 also needs #1510 |
| #218, #140 | A person with real devices and a screen reader. #140 also needs Firefox and WebKit in CI |
| #222 | Owner: must the server file include the capitalization, or is a link enough? |
| #536 | Owner: the ten area names from the reports |
| #139 | On nine older views, focus does not go to the heading; the matrix is not named in #118 |
| #741 | Flags for U001 to U203, an extension register, and 12 routes missing from the route list |
| #809 | Its record says that no design frames exist; they do, and need linking. See #1674 first |
| #820 | Built and switched off. Owner: publish it. The correction link is not used on any page |

#108, #110 and #111 stay open while the issues under them are open.

## Owner decisions

The one list is on [#547](https://github.com/DeFiScoring/website/issues/547#issuecomment-8076659182). New ones from today, with draft wording: [score history and address lookup](../../decisions/score-history-and-address-lookup.md).

## Next, without a decision

1. #139: move focus to the heading on the nine older views listed in `test/acceptance/views.json`.
2. #741, #809 and #820: the items in the table that need no owner.
3. Runner lines for `corrections-d1`, `published-links` and `source-eligibility` (asked for on #200).
