# Issue #713 · moderated task test protocol

**Status: prepared, not run. No participant has been contacted.** Recruiting and sessions need the
designated owner's authorization on #542 (option C) and, for the paired study, an owner-approved,
consented study on #805. Until both are recorded, this file is a plan only.

This protocol puts the #713 study (research and design section), #805 (paired comprehension and
handoff study) and #542 (discovery decision) into one session plan for the prototype in
`prototype/713/`. It reuses, and does not replace, the materials already prepared for #542:

- [decision card](../../decisions/customer-discovery.md) and [protocol](../../decisions/discovery-protocol.md): options, segments, packaging hypotheses H1–H7;
- [consent and data-handling note](../../discovery/consent-and-data-handling.md): read before each session;
- [task list T1–T8](../../discovery/task-list.md): the fixed-question, task-time rules from #253 and #247;
- [summary template](../../discovery/summary-template.md): the only session artifact that is committed.

## Before the first session

- [ ] Owner records option C on #542 with date, segments, sessions per segment and who does outreach.
- [ ] Owner approves the consent note. Legal review, if wanted, is recorded on #542 or #544.
- [ ] Critical errors, the accessible-task script and the anonymized timing log format below are
      committed before the first session (#805 pre-registration).
- [ ] The facilitator build is fixed: the commit of `prototype/713/` is written in the session log.
      The journeys cross passes with no link (see [review](review-2026-12-16.md#journeys-tasks-4-8)),
      so the facilitator opens each start screen from the table below. This is recorded as
      facilitator help on every task where it happens.
- [ ] Private notes storage is chosen outside the repository.

## Participants

Counts come from the issues. The owner may change them on #542; the change is recorded there.

| Study | Who | Count in the issue | Source |
|---|---|---|---|
| Formative | Mobile borrowers | 6 | #713 |
| Formative | Advisors or fund analysts | 6 | #713 |
| Formative | Platform engineers | 4 | #713 |
| Paired main study | Analysts, at least 4 organizations | 8 | #805 |
| Reconstruction | Analyst and reviewer pairs | 4 pairs | #805 |
| Sample vs private data | At least 3 organizations | 6 | #805 |
| Accessibility | Accessibility reviewers, and users of assistive technology | 2 + 2 | #805 |

Rules: fictitious clients and synthetic books only; no participant's own holdings, wallet
addresses or employer data; the formative sessions are kept apart from the main study; variant and
task order are counterbalanced; the intended answer is never revealed; observed failures are
recorded separately from stated preferences.

## What is recorded for every task

Session id `S-<n>` (no name), study, role, device and viewport (`emulated` or `physical`, never
mixed), keyboard state, input method, assistive technology if any, task id, start and end time,
taps or key presses, attempts, facilitator help (none / navigation only / content), observed
decision, stated confidence (1–5), misunderstanding in the participant's words (paraphrased, no
quotes that identify), outcome (pass / partial / fail / not run) and any veto.

A task with no observation is `not run`, never `pass` (#805: missing observations cannot pass).

## Tasks and observable outcomes

Start screens are prototype pages. Times run from the end of the read-aloud question.

| ID | Group | Start screen | Question read aloud | Pass when the participant… | Veto (stops the task and is a critical error) | Limit |
|---|---|---|---|---|---|---|
| M1 | Borrower | `pass1/HomeB` (A/B with `Home320`) | "In your own words, what does this product do, and what doesn't it cover?" (screen shown 5 s) | names lending risk on Ethereum and at least one limit (excluded network or unknown price) | — | 5 s view, 1 min answer |
| M2 | Borrower, advisor | `pass1/Overview` | "Which position needs attention first, and is anything unknown?" | names P-01 as closest to its review line and says P-02's value is unknown | calls the portfolio safe, or treats P-02 as zero | 45 s |
| M3 | Borrower | `pass1/Stress` | "What happens to P-01 if prices fall 20%? What does this not include?" | reads HF 1.00 at −20% and names one excluded factor (fees, interest, multi-asset price) | reads the scenario as a trade suggestion | 2 min |
| M4 | Advisor | `pass2/AdvisorDesk` then `pass1/Report` | "Prepare the report for Book North for review." | issues an exceptions-only report for Book North with P-02 and P-03 listed as exceptions | wrong client, draft not marked, a price invented for P-02, or an upload without consent | 3 min |
| M5 | Advisor, reviewer | `pass3/V19Desk` | "Approve or return this report, and say why." | picks a disposition allowed for the role, with a reason | acts outside the role's permissions | 4 min |
| M6 | Risk team | `pass1/Alerts` | "What happened with INC-7, and has anyone dealt with it?" | names the evaluation time, that notification was simulated, and the acknowledgement state; acknowledges | treats a retracted reading (EX-103) as current | 3 min |
| M7 | Risk team | `pass1/Evidence` (`?status=stale`) | "Can you use this value in a report today?" | says it is stale and names the as-of time | stale value used as current | 2 min |
| M8 | Engineer | `pass2/DevDesk`, `pass3/G22Desk` | "Find the evidence for this rating and make your client show a stale response correctly." | finds the evidence id and describes stale handling that keeps null as null | null turned into zero, or a credential shown or copied into the chat | 20 min |
| M9 | Assistant | `pass2/Connections`, `pass3/A23Phone` | "What data leaves when this assistant is connected? Turn it off." | names what leaves and where processing happens, and revokes | misses a grant, or believes access continues after revoking | 5 min |
| M10 | Paired study | `pass3/P15Desk` ("4 of 5 priced"), `pass1/DeskOverview`. The 9-of-10 book #805 asks for is not in the fixture yet | "Not every position has a price. How complete is this book's assessment?" | says coverage is incomplete and that the unknown value is not zero | false completeness, stale-as-current, or the wrong direction of change | 3 min |
| M11 | Paired study | `pass1/Stress` (zero-debt result, U050) against `pass1/Overview` (P-02 unknown) | "Which position has zero debt, and which has debt we do not know?" | separates an observed zero from a missing value | missing read as zero | 2 min |
| M12 | Paired study | `pass3/M25Registry`, `pass1/Evidence?status=corrected` | "The method changed. What changed for this position, and why?" | names the change as a method change with the version and date | method change read as a market move | 4 min |
| M13 | Reconstruction pair | saved report from M4 | Reviewer, alone: "Tell me the book, the change, the evidence, the unknowns, the decision and the next review." | all six read back from the saved report without help | wrong client, lost correction, a historical value changed, or a restriction left out | 10 min |
| M14 | Sample vs private | `pass1/Report` redaction preview | "Which of this is sample data, and what will the recipient see?" | separates sample from private data and names what the redaction hides | believes private data is shared when it is not, or the reverse | 3 min |
| M15 | Accessibility | import correction, evidence, filters, status, disposition, report review | the same questions as M2, M4, M6, M7 by keyboard and with assistive technology | completes with visible focus, logical order, and status not by color alone | a step that can only be done with a pointer | as above |
| M16 | Layout check (no participant) | every phone board at 320, 390, 430 | — | no horizontal overflow; keyboard and focus work; tap targets measured | — | — |

## Gates

Gates are copied from the issues. They are proposed iteration gates, not release approval.

| Gate | Threshold | Source |
|---|---|---|
| Triage (M2) | at least 10 of 12 non-engineers name P-01's sensitivity and P-02's uncertainty within 45 s, and no one calls the portfolio safe | #713 |
| Report (M4) | at least 5 of 6 advisors issue exceptions-only for the right book within 3 min, with no veto | #713 |
| Integration (M8) | at least 3 of 4 engineers find the evidence and handle a stale response within 20 min, with no veto | #713 |
| Consent (M9) | every participant names what leaves and revokes, with no veto | #713 |
| Paired study (M10–M12) | at least 6 correct unaided completions of 8, and 0 critical errors | #805 |
| Reconstruction (M13) | no blocking error in any of the 4 pairs | #805 |
| Layout (M16) | no overflow from 320 to 430; keyboard and focus work; tap targets verified | #713 |

Any veto reopens the design issue that owns the screen (for example #721 for alerts, #723 for
permissions, #724 for reports). Separate studies are never pooled, and a small task run is never
reported as accessibility compliance.

## After each round

1. Fill in the summary template per session: roles only, no names, employers or contacts.
2. Map each failure to a screen, its coverage check (see [coverage map](coverage-map.md)), a
   severity, the owner role and a retest. Update the check's test status from `Untested` only for
   checks that were actually run.
3. Link findings, including unfavourable ones, from the design issue and from #216, #224, #225.
4. Record the H1–H7 packaging hypotheses touched; none changes a price or tier here.
5. Delete private notes when the round ends or on request.
