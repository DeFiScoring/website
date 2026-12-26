# Owner decisions waiting: start here

Prepared 2026-12-23 by Session 16, extended by Session 08 on 2026-12-23, 2026-12-25 and 2026-12-26. Seven separate decisions, one card each. Nothing below is approved unless it says so.

| # | Decision | State | Recommendation | Card |
|---|---|---|---|---|
| 1 | Wallet-credit wording (#545) | Undecided | Option 2 or 3. Both remove the FICO comparison and lending claims, which no validation supports | [Card](wallet-score-naming.md) |
| 2 | Public positioning (#539) | Undecided. Needs 1 first | Option C, staged: change the lead after the first published risk snapshot | [Card](public-positioning.md) |
| 3 | Data licensing (#195) | **Deferred on 2026-12-15.** M1 publishes only permitted fields | Keep the deferral. To leave it, someone must first read the providers' terms | [Card](source-activation-packet.md) |
| 4 | Outside compute (#528) | **Decided on 2026-12-19:** stay on option (a) | Two blanks are left, below | [Card](../architecture/outside-compute.md) |
| 5 | Regulatory perimeter (#544) | Undecided | Option A: publish control facts only, with no reference to any regime | [Card](regulatory-perimeter.md) |
| 6 | Commercial packaging (#542, #223) | Undecided | Keep live prices until there is buyer evidence. Answer P1 and P5 now | [Card](commercial-packaging.md) |
| 7 | External review (#543) | Undecided | Option (b). Name one person for E4, which costs nothing | [Card](external-review.md) |

None of these recommendations is legal advice.

## Answer sheet

Reply with the number and a letter, for example "1 A, 2 A". Anything you skip stays as it is, and the features that depend on it stay off. Sessions may not fill this in for you.

| # | Question | Options, recommended first | What it unlocks |
|---|---|---|---|
| **Quick answers** | | | |
| 1 | How are health factors rounded on an exact tie? (#797) | **A** ties to even (0.1596). **B** ties up (0.1597) | Closes the last question on #797 |
| 2 | What does the daily API limit count? (#798) | **A** per customer. **B** per key, so a second key brings a second allowance | Closes the last decision on #798 |
| 3 | Which plans export a personal report? ([D2](design-owner-decisions-2026-12-22.md#d2-report-exports-by-plan)) | **A** Pro and above. **B** Plus and above. **C** Pro gets data files, Plus adds PDF | U078, the last undecided plan design |
| 4 | Who writes the assistant's answers? (#806) | **A** fixed wording until people have rated drafts (#804). **B** an approved model may draft | Which version of #806 is finished first |
| 5 | Is this true: "No outside data residency or spend applies while we stay on option (a)"? (#528) | **A** yes. **B** no, and what applies | Closes the last item on #528 |
| 6 | Is the claims policy approved, and which claims register stays? (#540) | Your choice; 28 phrases still need one each before 2027-03-31 | Policy approval on #540 |
| 7 | Are the file owners in `docs/contract-index.json` confirmed? (#1025) | **A** yes. **B** no, with changes | First criterion of #1025 |
| **Privacy** | | | |
| 8 | Who reviews a challenged answer, may they see the member's figures, what does the privacy policy say, and how long is it kept? (#806) | `answer-review.md` in this folder has the options and exact wording. It arrives with DeFiScoring/website#1669 | Migration `0087`, then `ANSWER_REVIEW_ENABLED` |
| 9 | How long is review telemetry kept? (#802) | **A** 180 days, the default for other stored data. **B** another period | Connecting the #802 store |
| **Positioning** | | | |
| 10 | Wallet-credit wording, then the lead message (cards 1 and 2) | Card 1: option 2 or 3. Card 2: C | #545, #539 |
| 11 | Does the site mention any regulatory regime? (card 5) | **A** no, control facts only | #544, and the statements page of #541 |
| 12 | Contact and incident wording for the trust page (#541) | Your text | Two of the blanks on #541 |
| **Data licensing** | | | |
| 13 | Stay with permitted fields only? (card 3) | **A** yes, keep the deferral. **B** no: someone must read each provider's terms first | #195 |
| **People and money** | | | |
| 14 | May participants be recruited, and with what budget? (#805, #830, #831, #742) | **A** interviews and the five-task test first. **B** wait | U093 to U095, #805. Without real people these stay "not run" |
| 15 | Who are the two raters, the adjudicators and the news judge? (#804, #854, #866) | Name roles; keep names out of the repository | #804, #854, #866 |
| 16 | May a test server with sample data be set up, with one test account per assistant host? (#868, #869) | **A** yes, sample data only. **B** wait | Real runs with ChatGPT and Claude |
| 17 | External assessment (card 7) | Option (b), and one person for E4 | #543 |
| **Launch** | | | |
| 18 | Turn anything on? | Nothing is recommended today. Each product has its own row in the [launch matrix](launch-matrix.md) | One product at a time |

## Answers that finish something

The same questions with their background.

| Your answer | What it completes |
|---|---|
| "No outside data residency or spend applies while we stay on option (a)" | The last open item on #528 |
| "The claims policy is approved", and which of the two claims registers is kept | Policy approval on #540. 28 registered phrases still need a decision before 2027-03-31 |
| One person to write their own answers to 15 news cases | The last open item on #854 |
| A retention period for review telemetry | Lets the #802 store be connected |
| Contact and incident wording for the trust page | Two of the blanks on #541 |
| One rounding rule for health factors: ties to even (0.1596) or ties up (0.1597). Recommended: ties to even, which the API and reports already use | The last open question on #797 |
| Whether the daily API limit counts per customer or per key. Recommended: per customer. Today a second key brings a second allowance | The last owner decision on #798 |
| "The file owners proposed in `docs/contract-index.json` are confirmed". Only DeFiScoring/website#1438 is still to land | The first criterion of #1025 |
| Whether answers from the research assistant stay in fixed wording, or an approved Workers AI model may draft them. Recommended: fixed wording until the human ratings of #804 exist | Which version of #806 is finished first |
| Who reviews a challenged assistant answer, and on what terms | Lets the review built in DeFiScoring/website#1669 be turned on |

## Related cards that are not in the seven

- [Customer discovery](customer-discovery.md) (#542): decide it before any study, pilot or price change.
- [Live configuration checklist](live-config-verification.md) (#543): only the owner can run it.
- [Design questions D1 to D14](design-owner-decisions-2026-12-22.md).
- [Pilot and renewal framework](pilot-and-renewal.md) (#830, #831).
- [Launch decisions by product](launch-matrix.md) (#873) and [release rules by product and cohort](release-matrix.json) (#834).
- **People to name:** two raters and an adjudicator for written explanations (#804), two adjudicators for the held-out study (#866), and a reviewer for each channel before it opens (#807, #872).
- **Live access:** a bounded model run (#804, #866) and one test account per assistant host (#868, #869). Until you approve them, those results stay "not run".
- [Closure register](closure-register.md): what each assigned issue still needs.

## How to record an answer

Fill in the "Outcome" table on the card, with a date and the deciding role, never a name. A comment on the issue is enough; a session can copy it into the card.
