# Decision record: who validates a model (#527)

Status: **decided** · 2026-12-18 · Deciding role: owner · Machine-readable form: [`validation-policy.json`](validation-policy.json) · Contract `model-validation` (`docs/models/validation.md`)

This record names no person. Validators and authors are identified only by opaque references, as `docs/models/validation.md` describes.

## Decision

The owner chose **option 2, separate person**, for the highest-stakes tier. A model is validated only by a person who did not author the model or its parameters.

| Tier (#526) | Independence | Scopes required | Maximum age |
| --- | --- | --- | --- |
| tier_1 | `separate_person` | conceptual soundness, implementation check | not set |
| tier_2 | `separate_person` | conceptual soundness, implementation check | not set |
| tier_3 | `separate_person` | conceptual soundness, implementation check | not set |

The owner decided tier_1 and said lower tiers may be the same or lighter. This record applies the same rule to every tier, because that is the strictest reading and needs no further decision. Lightening tier_2 or tier_3 to `second_role` is a later dated record, not an edit to this one. The gate accepts a stronger level (an external reviewer or a review group) wherever `separate_person` is required.

**Reason.** A second role held by the same person does not give an independent check, which is the point of validation. External review (option 3) and a standing group (option 4) need budget, an outside party or more people than the project has today. Option 2 gives a real second pair of eyes without spend.

## What "validated" means

> A model version is validated when a person who did not author the model or its parameters has reviewed its conceptual soundness and checked its implementation against named evidence, including at least one independent oracle or reconstruction, for exactly those parameters, and recorded the outcome. It does not mean the model has been tested against outcomes, certified, or reviewed for compliance with any supervisory standard.

A card may quote that paragraph. The card's one-line status comes from `validationStatement()`, for example: "Reviewed by a person who did not author it on 2026-12-02 (conceptual soundness, implementation check); passed. Not validated against outcomes."

## When no validator is available

The model **stays unpublished**. It does not publish with a stated limit. The gate returns `validation_missing (separate_person, conceptual_soundness+implementation_check)` and the version waits in canary or shadow until a separate person records a pass.

## Evidence that was not obtained

- **External review quotes:** not obtained. Option 2 does not need them.
- **Legal advice on whether supervisory model-risk guidance applies:** not obtained. This is an open risk, not a conclusion. No page may say that such guidance does or does not apply, and no page may present this validation as compliance with it.
- **Number of people able to review without having authored:** not recorded here. If it is zero for a model, that model stays unpublished.

## Spend and prerequisites (#202)

None. Option 2 needs no budget or outside party, so no entry is added to the #202 register.

## Enforcement and follow-up

The policy is recorded but **not enforced in production** (`"enforced": false`). `validationGateFor()` reads it and fails closed today in tests. Enforcement needs:

1. a migration slot for `model_validations` (S03, #200);
2. one gate call in `model-change.js` `promote()` (S08, #670);
3. account-bound identity references (#239 roles, #236 audit), so that two references mean two people.

These are already tracked by #185, #670, #239 and #236. No new issue is needed for this record.

## Prohibited interpretations

- This record does not authorise regulatory, underwriting or credit claims.
- A pass is not certification, a compliance attestation or a statement of predictive accuracy.
- Earlier cards keep the statement that applied when they were published. A change to this policy is a new dated record.
