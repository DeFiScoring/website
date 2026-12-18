---
issue: 527
title: "Validation policy decided: a separate person validates every model"
date: 2026-12-18
---

- The owner's #527 decision is recorded in `docs/models/validation-decision-527.md` and `docs/models/validation-policy.json`. A model is validated only by a person who did not author it, at every tier. When no such person is available, the model stays unpublished.
- `test/model-validation.mjs` loads the recorded policy. It checks that an author validating their own model is refused, that a review by a second role alone is refused, and that a version with no validator stays blocked.
- The policy is recorded but not yet enforced in production. Enforcement still needs the `model_validations` migration slot (S03) and a gate call in `promote()` (S08).
