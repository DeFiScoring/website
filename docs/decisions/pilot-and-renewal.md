# Three-team pilot and renewal framework (#830, #831)

**State:** not authorized. No team has been contacted, offered a price or enrolled.
**Deciding role:** the designated owner.
**Prepared:** 2026-12-23, Session 16.
**Calculator:** `scripts/validation/pilot-economics.mjs`. It is tested on invented records only (`test/risk-pilot-economics.mjs`).

The pilot asks one question: do teams come back to the report every week when they have a reason to? The renewal step asks a second one: will they pay to continue at a cost we can carry?

## Stage 0. Before anyone is invited

Every line must be true. If one fails, the exercise runs on invented data only.

| Gate | Passes when | Today |
|---|---|---|
| Scope | Each promised input and output is listed once | Not written |
| Source rights | Each one is marked permitted in the rights matrix | No licence row permits any use (#195) |
| Service boundary | Someone who did not write it has reviewed it | Not reviewed |
| Report gate | The personal Pro report has passed release review | Pending owner ([launch matrix](launch-matrix.md)) |
| Privacy gate | Retention is set and tenant separation is qualified | Retention period set to 180 days on 26 December 2026 (#802), not running yet; #822 open |
| Comprehension | The #805 study has passed | Not run |
| Authorization | The owner has dated separate approvals for contact and for spending | Not given |

## Stage 1. Start gate

- Each offer states the unit, currency, price, duration, permitted use and support.
- **Pass:** two independent buyers accept a dated, priced scope.
- A trial, a compliment or a stated intention does not count.
- **If it fails:** stop. Don't start a free pilot to rescue it.

## Stage 2. Four eligible weeks, three teams

- A week is eligible only if the reason was written down before it began: a material event in scope, or a review agreed in advance.
- The first four eligible weeks count. Later weeks cannot replace a poor one.
- A review counts when it has a decision, permitted evidence that was retrieved again, and an outcome. "No change" also needs a reason.
- **Pass:** at least two teams complete three of their four weeks, and each has at least one review it started itself.
- Fewer than four eligible weeks, or fewer than three teams, is **incomplete**. It is not a pass or a fail.

Record all weeks, not only good ones: reminders sent, failed attempts, support help, missed events and false recovery alerts. Settle those problems before reading anything into adoption.

| Result | Outcome |
|---|---|
| Both gates pass | Continue to Stage 3 |
| Start gate passes, repeat use fails | Narrow the offer |
| Start gate fails | Stop |
| Records or weeks missing | Incomplete. No conclusion |

## Stage 3. Renewal

| Question | Rule |
|---|---|
| What did it cost? | Seven recurring lines: source, compute, storage, delivery, rendering, support and analyst time. Setup and research are shown apart. Low, central and high cases |
| Can we state a margin? | Only when every cost and revenue line is known and the totals agree. No completed review means no unit cost |
| Did they renew? | Four separate answers: paid, waiting on procurement, refused, unknown. "Paid" needs a payment date and reference |
| **Pass** | Two independent teams pay to continue, on a scope we can sustain |
| **If it fails** | Offer something narrower if anyone paid or is in procurement. Otherwise stop |

## Stage 4. Expansion, only after a renewal pass

- **Embedded ratings API:** four qualified interviews, and two independent teams with the same recurring job who agree to test it.
- **Another asset class or integration:** two teams with repeated need, plus a supported source, conformance, comprehension, rights, reliability and a ready method. Unsupported chains stay out.
- **Comparison with other products:** four questions frozen in advance, this product and two permitted alternatives. Anything we could not inspect is "unknown".

Passing a gate makes something ready for an owner decision. It never changes a price, a cohort or a release by itself.

## What will never be claimed from this pilot

Avoided losses, market leadership, superiority, or demand beyond the teams observed.

## Next owner step

Decide [customer discovery](customer-discovery.md) first. The #801 interviews show whether a priced offer is worth making. Then approve or refuse Stage 0 with dates.

## Outcome (owner fills in)

| Field | Value |
|---|---|
| Contact approved, date | |
| Spending approved, date and limit | |
| Scope version | |
| Service boundary reviewer role, date | |
| Stage reached | not started |
