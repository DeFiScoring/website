# Decision card: customer discovery, moderated task testing and packaging hypotheses (#542)

**State:** undecided. No interview, task test or survey has been run, and **no customer evidence exists**.
**Deciding role:** the designated owner. The owner also decides who conducts outreach and any spend on recruiting.
**Prepared:** 2026-12-15, S10, from main `4f50091a`.
**Related:** #216, #224, #225 (journeys to test), #223 (tiers), #253 and #247 (task-time protocol), #539, #545.

## Options

| Option | What runs | Needs before the first session |
|---|---|---|
| A. Defer | Nothing until the M1 public slice exists to show (#169, #183) | — |
| B. Interviews now | Interviews with the segments the owner picks | Guide, consent note and the owner's session counts per segment |
| C. Interviews plus moderated task tests | B, plus task tests on #216, #224 and #225 once each journey is usable | B, plus the task list and the participant build of each journey |

The research reports name these candidate segments. None is chosen here:
- funds;
- lenders and credit teams;
- custodians;
- protocol risk teams and vault curators;
- exchanges;
- compliance teams;
- consultancies.

## Prepared materials (not used until the owner chooses B or C)
- [`docs/discovery/interview-guide.md`](../discovery/interview-guide.md)
- [`docs/discovery/task-list.md`](../discovery/task-list.md), which reuses the fixed-question and task-time protocol of #253 and #247.
- [`docs/discovery/consent-and-data-handling.md`](../discovery/consent-and-data-handling.md)
- [`docs/discovery/summary-template.md`](../discovery/summary-template.md), shown only with invented, labelled participants.

## Packaging hypotheses
None is assumed true. Every status is **untested**.

| # | Hypothesis | Today in the repository | Evidence that would promote it to an issue |
|---|---|---|---|
| H1 | The reports' four-tier ladder fits better than the current four tiers | free, pro, plus, enterprise (`worker/lib/tiers.js`) | At least half of the sessions in each chosen segment sort their needs into the proposed ladder without prompting, and none into the current one. The owner sets the threshold before the round. |
| H2 | The pricing unit should be the workspace, the number of assets monitored, API usage or portfolio size | Per-account monthly tier | Participants name the unit their budget is set in, and who approves it |
| H3 | Team workspaces are wanted | None | More than one role per organisation in the task tests needs a shared view |
| H4 | Single sign-on for customer organisations is wanted | None | A security or procurement requirement is stated as blocking |
| H5 | Service levels by tier are wanted | Enterprise "SLA" in a comment only (`tiers.js` header) | A written uptime or support requirement is stated as a purchase condition |
| H6 | SDKs are wanted | Public API only | Integration tasks fail or take too long without one (task-time protocol) |
| H7 | Committee report templates are wanted | Reviewer report (#225, #234) | Reviewers re-format the exported report for a committee in the task test |

## Rules
- No participant's name, employer or contact detail appears in any public issue, summary or commit.
- Notes stay private, outside the repository.
- A proposed change to tiers or prices is its own decision. It updates `test/claims.mjs` and the #223 tier fixtures in the same change. None is made here.
- Findings, including unfavourable ones, are linked from the journey issues they affect (#216, #224, #225).
- Competitor prices carry a source and a retrieval date, or are removed.

## Outcome (owner fills in)

| Field | Value |
|---|---|
| Option | |
| Date | |
| Segments, and sessions per segment | |
| Who conducts outreach | |
| Recruiting spend (#202 row if any) | |
| Round state | not opened / open / summarised |
