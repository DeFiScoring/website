## Unreleased — Validation policy decided: a separate person validates every model (#527)

- The owner's #527 decision is recorded in `docs/models/validation-decision-527.md` and `docs/models/validation-policy.json`. A model is validated only by a person who did not author it, at every tier. When no such person is available, the model stays unpublished.
- `test/model-validation.mjs` loads the recorded policy. It checks that an author validating their own model is refused, that a review by a second role alone is refused, and that a version with no validator stays blocked.
- `promote()` now enforces the policy once the owner records the governance cutover (#526). A version created at or after the cutover needs a current validation of exactly its parameters by a separate person. Migration 0065 stores the records and refuses the same step in the database. No cutover is recorded, so nothing changes in production yet.
- A validation counts for 365 days, at every tier. After that, promoting the version needs a new one.
- The admin model view lists the missing review and validation as promotion blockers.
- An AI session is not a validator. A person records the outcome.
- `INSERT OR REPLACE` can no longer turn a failed validation record into a passed one (0065).
- A validation record needs readable dates (0065). A failed one with an unreadable date used to sort below an older pass and be ignored by the database check.
- When a pass and a failure carry the same time, the model card now names the later record, as the promotion check already did.
