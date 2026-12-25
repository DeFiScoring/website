# Owner decisions waiting: start here

Prepared 2026-12-23 by Session 16, extended by Session 08 on 2026-12-23 and 2026-12-25. Seven separate decisions, one card each. Nothing below is approved unless it says so.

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

## Answers that finish something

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
| Who receives a challenge to an assistant answer | Lets the last part of #806 be built |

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
