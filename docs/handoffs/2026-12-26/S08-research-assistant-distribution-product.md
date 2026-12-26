# Session 08 handoff, 2026-12-26

Status of every assigned issue, criterion by criterion: [closure register](../../decisions/closure-register.md). Questions for the owner, with options and a recommendation: [answer sheet](../../decisions/owner-packets.md#answer-sheet).

## Pull requests

None of these is approved for merging. None but the last carries a migration.

| Pull request | What it does | Check on 2026-12-26 |
|---|---|---|
| DeFiScoring/website#1407 | Closure register, owner answer sheet, news through vault loans (#855), queue-growth board (#740) | Its suites pass |
| DeFiScoring/website#1438 | One rights, consent and limit check for website, API, assistants, embeds and files (#797 to #800, #867 to #870, #1025) | `channel-policy` 86 checks, 24 of them fail on the old code; `mcp-portfolio` 56, `mcp-hosts` 57 |
| DeFiScoring/website#1603 | Research assistant page, flag off (#806) | Page suite 86; browser suite at 320, 390 and 1440 px |
| DeFiScoring/website#1671 | Approvals and telemetry pages say "could not be read" instead of "none" (#713, #802) | 15 and 12 checks |
| DeFiScoring/website#1614, then DeFiScoring/website#1674 | Mobile report checks; code and tests behind the 203 design checks (#713, #833) | See "Design checks" below |
| DeFiScoring/website#1697 | Plain wallet-link messages, audits by protocol (#713) | 29 checks |
| DeFiScoring/website#1669 | People review challenged answers (#806). **On hold:** migration 0087, and the flag stays off | 69 checks |

DeFiScoring/website#1340 is contained in #1407 and closes when #1407 merges.

**Together:** `main` at `20c862eb` with #1630, #1631, #1633 and the first six rows merges without conflicts. Full suite: 600 of 602 suites. One failure was real, a filter label in #1697 that read as a coverage claim; it is fixed and pushed. The other came from the test machine: `node_modules` was a link, and its path ended up in a generated file. That suite passes 64 of 64 with a normal install. The full suite was not run again after the fix.

## Design checks

`node scripts/validation/ui-evidence-run.mjs` (#1674) runs every suite the 203 checks cite and looks for each quoted check as passed. That shows the check ran, not that it is enough: no row is accepted until a named reviewer records it.

- The "correct client and cutoff" check now runs for a client's book, on the page that #1568 put on `main`, at five phone widths. A page that keeps the previous client's report fails it.
- U078 waits for answer 3 on the sheet.
- U093 to U095 need people. Steps and a blank record sheet are in `docs/validation/manual-runs.md` (#1674). Nothing has been run.

## For other sessions

- **Purpose policy (Session 02):** `createMcpServer` in #1438 needs `mayRead({ tenant, user, book })` and does not start without it. A policy plugs into `store.rights`.
- **Paid execution (Session 07):** the assistant server still refuses any AI, ledger or billing dependency.
- **#1671 and #1689** both rewrite the privacy page and the consent banner. Whichever merges second needs a merge by hand.
- **#1603 and #1597** both change `research/portfolio/index.html`. Keep the `pf-assistant` link, then the `pf-runs` block.
- **CI lines to add** once each pull request is on `main`: `closure-register`, `news-evidence-probes`, `channel-policy`, `api-v2-canonical`, `workerd-distribution`, `approvals-checker`, `telemetry-consent`, `answer-review`, `account-audit-gaps`, and the browser step `node test/pro-mobile-report.cjs`.

## Known gaps, not fixed here

- `assets/js/reviewer-report.js` posts to `/regenerate`, which no route serves (Session 07).
- `/research/portfolio/` asks for `/api/v1/portfolios/{id}/analysis`, which no route serves (Sessions 06 and 07).
- One person with two accounts could review their own answer. The account check can't see that; the reviewer list the owner approves has to.
- Two rules for rounding health factors on an exact tie still exist (answer 1).

## Next steps

1. Merge what the owner names, in the order of the table.
2. Check #740 and #855 on `main`, then close them. Refresh the register: about 24 criteria wait only for #1438 to land.
3. Record the owner's answers in the decision cards, then finish what each one unlocks.
4. Keep #1669 closed to merging until the migration hold on #200 is lifted and its decision card is filled in.
