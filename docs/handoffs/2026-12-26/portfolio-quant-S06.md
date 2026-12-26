# Session 06 handoff: portfolios, multi-wallet and quantitative risk (2026-12-26)

Synthetic data only. Nothing was deployed, no migration was applied to a real database, and no flag was turned on. It continues `docs/handoffs/2026-12-25/portfolio-quant-S06.md`. Claim: `DFS-20261226-S06` on #200.

## What changed today

| PR | Issues | What it does | Needs first |
|---|---|---|---|
| DeFiScoring/website#1692 | #827 | A limit is undecided while a value it depends on is missing | nothing |
| DeFiScoring/website#1693 | #850, #871, #791 | A health factor below 1 never shows as 1, on any surface | nothing |
| DeFiScoring/website#1694 | #827 | Policy routes, and a review as it stood on an earlier day | #1599 |
| DeFiScoring/website#1609 | #847, #230, #848 | Now contains #1597 and #1605, with their one conflict resolved | nothing |

The workflow test in #1609 (`test/portfolio-qualification.mjs`, 78 of 78) now follows one stored snapshot through cash flow, loans, the Pro report and the saved report, and through a corrected price, a wallet that leaves, another account and a sign-out.

The other pull requests are as the 25 December handoff describes them: #1634, #1629, #1623, #1606, #1605, #1597 and #1599.

## Merge order

1. #1634, #1629, #1623, #1606, #1692, #1693, #1635: any order.
2. #1597, which contains #1605. Then #1609, which contains #1597. Merging #1609 alone brings in all three.
3. #1599 (migration 0085) only when Session 01 says on #200 that the migration hold is over. Then #1694.
4. Then open a pull request for `claude/nice-hawking-whmt9k-s06-policy-holdings`. It holds #1599, #1609 and #1692, tests a policy limit on a stored portfolio run, and passes 26 of 26.

#1666 regenerates the example reports. It has to be regenerated again if #1629 or #1693 merges after it.

## Questions that are now settled

- **A missing price makes an assessed-value limit undecided** (#1692). A breach stays a breach when every missing value is in the group that is over. A holding marked as not assessed is still outside assessed value.
- **How an urgent exception ends** (#1694). There is one kind of exception. It ends at its expiry, to the millisecond, or earlier when it is withdrawn or a new policy version starts. Nothing renews it, and no route skips the reviewer.
- **What a policy change does to earlier dates** (#1694). A review uses the version that applied on the portfolio's own date. With `known_at` it repeats what was said on an earlier day; later decisions do not change that answer.
- **A health factor below 1** (#1693) shows as the last step below 1 that the surface can show, for example 0.99. Its deficit shows as at least 0.01.

## Issues

| Issue | What is left | Who |
|---|---|---|
| #1024 | Close after #1605, #1597 or #1609 is on `main` and checked there | Next session |
| #847 | The same, for #1609 | Next session |
| #827 | #1692, #1599, #1694 and the branch in step 4 | Next session; owner |
| #850, #851, #852, #845, #812, #815 | Frames and real devices (#833) | Design |
| #829, #771, #825 | The pull requests above; then real rate, holiday, venue and exit-depth sources | Data; owner |
| #848 | Alert handover, on #1476; a schedule and a source that reads balances | #1476's session; data |
| #230, #231 | A reader for assets with several underlyings; shock values with a source | Data |
| #233 | Views of a concentration screen and an incident queue: neither screen exists yet (#230, #232) | Design |
| #226 | Migration 0060 and its flag | Owner |
| #760, #749, #826 | Independent reviewers | Owner |
| #509, #511, #512, #515, #516, #520, #522 | Licensed or recorded data, limits and reviewers | Owner; data |
| #783, #784 | Decision 1 below | Owner |
| #116, #224 | Epic and sign-off | Owner |

## Owner decisions

1. **#783, #784: where do a customer's bills, balances and flows in a report live?** On the device (recommended): nothing is stored on the server except a digest, so a copy can be checked later, but the section opens only where it was saved. On the server: it opens anywhere, and needs a new table, a retention period, and export and deletion of the figures. Nothing is built for either.
2. **#827: may an owner working alone put their own policy in force?** Today no, because the book has no reviewer. Recommended: keep it. If yes, the policy should say on every review that nobody independent approved it.
3. **#749: two independent people** to fill in `review-pack.md` from #1490, each alone.

## Test registration

Asked of Session 01 on #200: `portfolio-qualification`, `portfolio-d1`, `portfolio-snapshot-d1` (with #1609), `pro-policies`, `pro-policies-d1` (with #1599), `client-policies` (with #1694) and `portfolio-policy-qualification` (step 4). The three `-d1` suites need `workerd`. Until then they are in the deferred lane, and hosted CI does not run them.
