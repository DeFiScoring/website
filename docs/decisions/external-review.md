# Decision card: external review

**State:** undecided. No external reviewer has been chosen, contacted or paid.
**Deciding role:** the designated owner.
**Prepared:** 2026-12-23, Session 16, from `main` at `266da9dd`.
**Related:** #543 (security review options), #127 and #469 (internal security work), #541 (trust page), #544 (legal review), #803, #821, #823 and #854 (independent checks), #202 (outside-spend register).

Several issues wait for a person who did not write the work. They need different people, so this card keeps them apart. A check by another AI session does not satisfy any row.

## What needs an outside person

| # | Review | Why it is needed | Material ready today | Spend |
|---|---|---|---|---|
| E1 | Security review of the deployed service | #543 asks for a recorded choice. The trust page (#541) cannot be published before its text is reviewed | Internal findings stay in private triage. Nothing is listed here | Yes, for options b and c |
| E2 | Security read of the trust page text | #541, before publication | [`confirmation-record.md`](../trust/confirmation-record.md) | None, if the owner names someone already trusted |
| E3 | Second implementation or audit of one report consumer | #803: both consumers were written by one session | `validation/reconstruction/contract.md` and its fixtures | Optional |
| E4 | Check of the news answer key | #854 asks for a human answer key. The 15 cases were written by the session that built the replay | [`answer-key.json`](../../test/fixtures/news-replay/answer-key.json) and the [replay notes](../handoffs/2026-12-22/news-claim-replay-854.md) | None |
| E5 | Mapping and ownership of the 193 study rows | #821: every row lists its issues; 52 need a person to choose the lead issue, and no person has confirmed a row | `validation/evidence-register/register.json` | None |
| E6 | Qualified review of permitted uses by country | #823 and #544 | [`regulatory-perimeter.md`](regulatory-perimeter.md) | Yes, if commissioned |

## Decision on E1

These are the options already on #543.

| Option | What happens | Reconsider when |
|---|---|---|
| (a) None for now | Rely on #127 and #469 | The first paid institutional pilot, or any change to sign-in |
| **(b) Scoped review of the deployed service after M1** | The owner chooses vendor, scope and date | The M1 slice is live |
| (c) Penetration test before a paid institutional pilot | As (b), started by the pilot | The pilot in [`pilot-and-renewal.md`](pilot-and-renewal.md) is approved |

Recommended: (b), with (c) as a condition of any paid institutional pilot. M1 is not live, so (b) costs nothing now and stops the question from being forgotten.

## The quickest item

E4 needs one person, the written cases and no spend. They read each case, write down the answer they expect without seeing the key, and compare. Every disagreement is recorded, including the ones where the key turns out to be right.

## What a review record must hold

- the reviewer's role and independence from the author, never a name;
- the date and the exact commit or file version reviewed;
- the result, including anything not looked at;
- for security work, only that a private record exists. No finding, hostname or vendor detail appears in public.

## Outcome (owner fills in)

| Review | Decision | Reviewer role | Date | Outside-spend row |
|---|---|---|---|---|
| E1 | | | | |
| E2 | | | | |
| E3 | | | | |
| E4 | | | | |
| E5 | | | | |
| E6 | | | | |
