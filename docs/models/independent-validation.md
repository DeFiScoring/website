# Decision package: who validates a model, by tier (#527)

**Status:** decided 2026-12-19 by the designated owner (package proposed 2026-12-15).

> **Superseded on 2026-12-23** by [`validation-decision-527.md`](validation-decision-527.md): the same rule for every tier, 365 days, and no publication while no separate person is available. The interim rule below (option 1, a second role) no longer applies. A second role can be the same person, so it is no validation. This page stays as the record of the options. How the checks work today: [`roles-and-people.md`](roles-and-people.md).

**Decision:** option 2, a separate person, for every tier: validation only by a person who wrote neither the model nor its parameters. Until the role model (#239) and audit (#236) can enforce that, option 1 applies as the interim rule, and the card says publicly "Reviewed internally by a second role". A model with no eligible validator stays unpublished. Option 3 (external review) is not adopted; it is reconsidered for the highest tier only once external quotes exist. No register row is needed, since the decision needs no spend or outside party. The card template ([`cards/_template.md`](cards/_template.md)) now quotes the definition below.

No reviewer identity appears here or on any public page (#237).

## Definition a model card can quote

> **Validated** means that a person other than the author reviewed the model's conceptual soundness (what it measures, why, and its stated limitations) and checked that the implementation computes what the card says, on the published fixtures, and recorded the result with a date and a role. It includes outcome tests only where the outcome definitions allow them (#249), and says so when they do not. It is not an audit, a certification, or compliance with any supervisory standard.

## Automated checks versus review

| Kind | What it covers | Who | Counts as validation? |
| :--- | :--- | :--- | :--- |
| Deterministic tests (class suites, `test/class-*.mjs`) | Fixture values, abstention, unit handling | CI | No: implementation evidence only |
| Robustness relations (`test/validation-class-robustness.mjs`) | Order, redelivery, point in time, unit, monotone | CI | No |
| Stability families (`test/validation-stability.mjs`) | Currency, shock, outage, stale quarantine | CI | No |
| Walk-forward against baselines (`scripts/validation/walk-forward.mjs`) | Out-of-sample behaviour, look-ahead and survivorship guards | CI on synthetic data today | No, until run on recorded data with outcome labels (#249) |
| Conceptual-soundness review | Card, factors, limitations | A person other than the author | Yes, with implementation check |
| External methodology review | Same, by an outside party | External reviewer | Yes, for the tier that requires it |

Automated checks are necessary for every tier and never sufficient on their own.

## Options per tier

Tiers are drafted in PR #670 (`docs/models/tiers-and-review.md`, open). This record uses its tier names once merged; until then it reads "lower" and "highest" tier.

| Option | Requirement | Cost | When validator unavailable |
| :--- | :--- | :--- | :--- |
| 1. Second role, same team | A role other than the author's signs; the card says "reviewed internally by a second role" | None | Model waits |
| 2. Separate person | Only a person who wrote neither the model nor its parameters; enforced by the role model (#239) and recorded in the audit (#236) | Needs at least two qualified people | Model stays unpublished |
| 3. External review for the highest tier | An outside methodology reviewer for named models before publication; lower tiers use 1 or 2 | Budget and a confidentiality arrangement; a #202 register row | Highest tier stays unpublished |
| 4. Standing review group | Charter, quorum and minutes | People and time | Per charter |

**Decided (2026-12-19):** option 2 for every tier once #239 can enforce it, with option 1 and a public limit statement until then; option 3 considered for the highest tier only after external quotes exist.

## Evidence

| Evidence | Status |
| :--- | :--- |
| Number of people able to review a model they did not write | Owner to state |
| What prospective institutional users ask for | Not obtained (owner's customer conversations) |
| Quotes for external review | Not obtained. Recorded as an accepted risk until obtained. |
| Legal advice on whether supervisory model-risk guidance applies to the service as offered | Not obtained. Recorded as an accepted risk until obtained. |

## Follow-ups

- Enforcement (#239, #236): a fixture where author and validator are the same principal and promotion is refused. This is a follow-up issue; no enforcement change is made by this record.
- Option 3 is not adopted, so no register row is added.
- Card template: done; it quotes the definition above and the interim wording.
