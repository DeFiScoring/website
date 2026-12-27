# Owner decisions: human review of assistant answers (#806)

Prepared 2026-12-26. Nothing here is approved. `ANSWER_REVIEW_ENABLED` stays off until every row under "Outcome" is filled in and migration `0087` is applied. How it works: [answer-review.md](../data-contracts/answer-review.md).

## 1. Who reviews

The code needs a person with the `analyst` role, because only that role has `disposition.record`. It does not choose anyone.

- **A. Use `analyst` (recommended).** No code change. Every analyst could then take a request.
- **B. A separate role or permission**, such as `answer.review`. It keeps financial figures away from other analysts, and needs a small code change first.

Name at least two roles or people outside the repository: nobody can review their own answer, and a request held for 72 hours can pass to someone else.

**What the code cannot stop:** one person with two accounts could send an answer from one and review it from the other. If that matters, ask reviewers to declare their member accounts.

## 2. May a reviewer read a member's figures

This is new. Today no analyst sees a member's holdings. While holding a request, a reviewer sees the question, every statement with its evidence, the names and values of the holdings shown there, loans on them, and the member's note. The reviewer does not see a name, email, wallet address, member id or portfolio id. Large or unusual holdings could still identify someone.

- **A. Yes, only while holding the request (recommended).** This is what the code does.
- **B. No.** The feature then stays off. A review without the figures could not check anything.

## 3. Wording

**On the page**, before the member ticks the box:

> DeFi Scoring can have a person check it. They see the question, every statement with its evidence, the names and values of your holdings shown there, and your note. They do not see your name, email or wallet address. You can take the request back until it is decided.
>
> ☐ I agree to show this answer to a reviewer

**In the privacy policy, section 2**, proposed new line:

> - Have a member of our staff check a research-assistant answer when you ask for it. They see that answer, the holdings and values in it, and your note, and only after you agree. We do not use it to train models.

**In section 6**, proposed new line:

> - **Answer checks.** We keep the copy you sent and your note for 180 days after the decision, or for [period from decision 6] if nobody decides. We keep the decision and the reviewer's explanation, which can name figures from the answer, as long as you keep the portfolio. If you take a request back, we erase the copy and the note at once. Deleting the portfolio or your account removes all of it.

`privacy.md` is unchanged until you approve this. Changing the agreement text later needs a new `CONSENT_VERSION`.

## 4. How long decided requests are kept

- **A. 180 days after the decision, then delete the copy and the note and keep the decision (recommended).** It matches the default period for other stored data (`DATA_RETENTION_DAYS`) and leaves time to dispute a decision. The daily retention job does this.
- **B. Until the account or portfolio is deleted.**
- **C. Another period.**

While a decision says an answer is not supported, the page needs that decision to go on hiding the figures. So the decision itself has to outlive the copy.

## 5. How soon a member gets an answer

The page promises no time. **Recommended:** keep it that way until reviewers have handled real requests.

## 6. How long a request that nobody decides is kept

Today it would stay until the member takes it back or deletes the portfolio.

- **A. 30 days after it was sent, then the copy and the note are erased (recommended).** The member sees that nobody checked it and can send it again. Reviewers have 72 hours each, so 30 days leaves room for several.
- **B. 180 days**, as for decided requests.
- **C. Another period.**

The erasure is built and waits for this number (`ANSWER_REVIEW_UNDECIDED_DAYS` in `worker/lib/retention-prune.js`).

## Outcome

Answers to 1, 2 and 4 were [recorded on #200](https://github.com/DeFiScoring/website/issues/200#issuecomment-8105421554) by the session the designated owner answered in. Rows 3, 5 and 6 are open.

| # | Decision | Answer | Role | Date |
|---|---|---|---|---|
| 1 | Who reviews (A or B) | The `analyst` role | Designated owner | 2026-12-26 |
| 2 | Reading member figures (A or B) | Yes, only while holding the request | Designated owner | 2026-12-26 |
| 3 | Page and privacy wording | | | |
| 4 | Retention period | A: 180 days, then the copy and the note are deleted and the decision stays | Designated owner | 2026-12-26 |
| 5 | Answer time | | | |
| 6 | Period for undecided requests | | | |

Then, in this order: lift the migration hold for `0087`, publish the privacy text, assign the role, and turn the flag on.
