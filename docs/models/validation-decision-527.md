# Decision record: who validates a model (#527)

Status: **decided** · 2026-12-18, review period and tiers added 2026-12-23, legal risk accepted 2026-12-27 · Deciding role: owner · Machine-readable form: [`validation-policy.json`](validation-policy.json) · Contract `model-validation` (`docs/models/validation.md`)

This record names no person. Validators and authors are identified only by opaque references, as `docs/models/validation.md` describes.

## Decision

The owner chose **option 2, separate person**, for the highest-stakes tier. A model is validated only by a person who did not author the model or its parameters.

| Tier (#526) | Independence | Scopes required | Maximum age |
| --- | --- | --- | --- |
| tier_1 | `separate_person` | conceptual soundness, implementation check | 365 days |
| tier_2 | `separate_person` | conceptual soundness, implementation check | 365 days |
| tier_3 | `separate_person` | conceptual soundness, implementation check | 365 days |

On 2026-12-23 the owner decided two more points:

- **Review period: 12 months.** A validation counts for 365 days from the time it was recorded, then the version needs a new one. A record may set an earlier `valid_until`; a later one does not extend the 365 days. A new model version always needs its own validation.
- **No lighter tier.** The same rule applies to every tier.

The age limit is checked when a version is promoted. It does not withdraw a version that is already active. The gate accepts a stronger level (an external reviewer or a review group) wherever `separate_person` is required.

**Reason.** A second role held by the same person does not give an independent check, which is the point of validation. External review (option 3) and a standing group (option 4) need budget, an outside party or more people than the project has today. Option 2 gives a real second pair of eyes without spend.

## What "validated" means

> A model version is validated when a person who did not author the model or its parameters has reviewed its conceptual soundness and checked its implementation against named evidence, including at least one independent oracle or reconstruction, for exactly those parameters, and recorded the outcome. It does not mean the model has been tested against outcomes, certified, or reviewed for compliance with any supervisory standard.

A card may quote that paragraph. The card's one-line status comes from `validationStatement()`, for example: "Reviewed by a person who did not author it on 2026-12-02 (conceptual soundness, implementation check); passed. Not validated against outcomes."

## When no validator is available

The model **stays unpublished**. It does not publish with a stated limit. The gate returns `validation_missing (separate_person, conceptual_soundness+implementation_check)` and the version waits in canary or shadow until a separate person records a pass.

## Evidence that was not obtained

- **External review quotes:** not obtained. Option 2 does not need them. Recorded as an accepted risk on 2026-12-19 ([`independent-validation.md`](independent-validation.md)).
- **Legal advice on whether supervisory model-risk guidance applies:** not obtained. On 2026-12-27 the owner accepted going without it as a risk, for now. That is not a conclusion about the guidance. No page may say that such guidance does or does not apply, and no page may present this validation as compliance with it.
- **People able to review without having authored:** none available on 2026-12-23, as reported by the owner. Until someone is appointed, new models stay unpublished.

## Spend and prerequisites (#202)

None. Option 2 needs no budget or outside party, so no entry is added to the #202 register.

## Enforcement

`promote()` reads this policy once the owner records the governance cutover (#526, migration 0045). From then on, a version created at or after the cutover cannot become active without a current validation record that meets it. Migration 0065 holds the records and refuses the same edge in the database. No cutover is recorded today, so the rule is built but not yet in force. The owner decided on 2026-12-23 to record the cutover only after a validator has been appointed.

## Still open

The owner's decisions, with a recommendation for each, are in [`roles-and-people.md`](roles-and-people.md#decision-packet-for-the-owner-527).

| Item | State | Who |
| --- | --- | --- |
| A separate human validator | None available on 2026-12-23. Until one is appointed, every new model stays unpublished. | Owner |
| Governance cutover (#526) | To be recorded after a validator is appointed. Until then the rule is not in force. | Owner |
| Identity references bound to accounts (#239, #236) | Not built. Until then, two different references show two people only if they are recorded honestly. | Engineering |

An AI session is not a validator. Its tests, reconstructions and notes can be evidence that a person reviews; they are never the sign-off.

## Prohibited interpretations

- This record does not authorise regulatory, underwriting or credit claims.
- A pass is not certification, a compliance attestation or a statement of predictive accuracy.
- Earlier cards keep the statement that applied when they were published. A change to this policy is a new dated record.
