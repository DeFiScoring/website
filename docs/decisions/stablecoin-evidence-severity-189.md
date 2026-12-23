# Decision card: which stablecoin facts move a severity (#189)

**State:** undecided. Until it is decided, the facts below are recorded and shown with their source and date, and no severity uses them.
**Deciding role:** the risk owner, with risk research.
**Prepared:** 2026-12-24, Session 05.
**Related:** #186 class gates, #251 class baselines, #525 critical conditions, #527 validation.

This card decides nothing. Every class limit is still unset, so no stablecoin rating is published under any option.

## What the code does today

From [`worker/lib/class-stablecoin.js`](../../worker/lib/class-stablecoin.js):

| Fact | Used in a severity | Recorded, not used |
|---|---|---|
| Redemption | Who may redeem (`access`); a suspension inside the window gives 100 | Fees, minimum amount, settlement time |
| Reserves | The type of the latest report; its age can withhold the dimension | The period and scope the report covers. Reserve composition and attestor independence have no field yet |
| Freezes | Whether the issuer can freeze, and whether it did inside the window | How many freezes the window holds. Holders and amounts have no field yet |

An access or report type that has no listed value already gives the worst severity, not a neutral one.

## The question

Should the facts in the last column change a severity, and if so, how?

| Option | Effect | Risk |
|---|---|---|
| 1. Show only (recommended for now) | Each fact is displayed with source and date, and the missing fields are added. No severity changes. | A poor redemption term is visible but does not move the number. |
| 2. Map them now | Each fact gets a severity table. | There is no baseline to set the values from, so they would be invented. |
| 3. Leave them out | Nothing is shown. | Hides what the issue asks for. |

## Recommendation

Option 1 until #251 has a measured baseline for each peer group. Then propose a table for each fact and validate it like any other model change (#527).

One rule can hold now. A halted redemption or broken backing is not a matter of degree, so it should not be averaged with other terms. A reviewer records it as a critical condition (`impaired_redemption`, `broken_backing`, #525), on evidence, beside the number.

## To record with the decision

- The option, the role that decided and the date.
- For option 2: the source of each value and the model version that carries it.
