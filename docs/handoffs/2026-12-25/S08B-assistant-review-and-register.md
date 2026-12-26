# Session 08B handoff: assistant review, register links and launch readiness

Session `DFS-20261225-S08B`, 2026-12-25, against `main` at `aa109725`. It continues `S08-launch-readiness.md` (in #1407). Synthetic data only. Nothing was deployed or switched on, and no approval, participant or device result is recorded.

## Pull requests, in the order to merge

| Pull request | Head | What it does | Waits for |
|---|---|---|---|
| #1671 | see PR | Two live pages said something untrue: failed approval scans, and the telemetry switch | nothing |
| #1407 | `0f63db15` | Closure register, launch matrix. Then close #1340 and check #740 and #855 on `main` | nothing |
| #1438 | `4f9f44b7` | One data-rights rule for the API and assistants; 24 blocked criteria | nothing |
| #1603 | `3f93ed4c` | Assistant page, off. #1607 is inside it | nothing |
| #1614 | `1dda9e62` | Mobile report checks | a workflow step |
| #1674 | see PR | The 203 design checks linked to code, tests and gaps | #1614 |
| #1669 | `1c387cfb` | Human review of a challenged answer (#806). Migration `0087` | #1603 and **the migration hold** |

#1407, #1438, #1603, #1614 and #1669 were merged together with `main`, and every registered suite passed. `class-network` failed once under parallel load and passed alone.

## By phase

1. **Assistant.** Built: stored runs are recalculated, altered ones withheld, the page is cleared when the account changes, and a challenged answer can go to a person. No person has reviewed one.
2. **Distribution.** #1438 is ready. Its 24 criteria can be checked only once it is on `main`.
3. **Product assurance.** Seven of eight mobile report checks pass in emulated Chromium. "Correct client and cutoff" stays unrun: #1478 added the client-book API, but no page shows a client's book (Session 07). Four designs stay partial for reasons a drawing cannot fix; see `docs/design/issue-713/evidence-required.md`.
4. **Evaluation.** The harnesses for #804 and #866 pass on synthetic cases. Every live model arm is **unrun**, and no person has judged a case.
5. **Launch.** Not ready. See the decisions below.

## Owner decisions this work waits for

| Decision | Unblocks |
|---|---|
| Who reviews challenged answers; may that role read a member's figures; the privacy wording; how long decided requests are kept | #806, #1669 |
| Which plans export personal reports (D2) | U078, releasing Pro reports |
| Quota per key or per grant; one rounding rule for exact ties | #1438, #1025 |
| Two named reviewers and a spending limit for a model run, or record the arms as unrun | #804, #866 |
| Contact with participants, and on what terms | #542, #801, #805 |
| Two products to compare with, after reading their terms | #831 |
| Someone with an iPhone, an Android phone and a screen reader | #742, #805, #833 |

## Found while linking the register, not fixed

| Finding | Owner |
|---|---|
| `assets/js/reviewer-report.js` posts to a `/regenerate` route the Worker does not have | Session 07 |
| `/research/portfolio/` asks for `/api/v1/portfolios/{id}/analysis`, which no route serves. Off by a flag | Session 06 or 07 |
| No page and no deployed server for assistant connections (U087 to U092) | needs a deployment decision |
| Account deletion works in the Worker, but the account page offers only an email link | Session 02 |
| The research switch on the Privacy page is read by no code | designated owner: remove it or connect it |

The state of each check was read from the source by automated readers. The script proves the files and suites, and prints a note when a quoted check was reworded. It does not prove the judgement.

## Next for a session

1. As each pull request lands, recheck its criteria on `main` and update the closure register: #713 (3), #806 (1 to 4) and #833 (3) are out of date there.
2. Remove `pending_pr` in `ui-evidence.json` once #1603 and #1669 are on `main`.
3. Runner lines still needed are listed on #200 (comment 8076416614).
4. Keep #105, #546, #713, #715, #834 and #843 open.
