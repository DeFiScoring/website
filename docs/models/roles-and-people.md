# Roles and people in model governance (#527, #185, #526)

Status: draft for the owner. The policy is [`validation-policy.json`](validation-policy.json), decided by the owner in [`validation-decision-527.md`](validation-decision-527.md). This page says how the code keeps to it, step by step, and lists what only the owner can do.

## The rule

**A role is not a person.** Public records name roles, so that nobody is identified (#237). Two roles can belong to one person, so two role names never show that two people were involved. Independence is shown only by two different person references, each taken from a signed-in account.

1. A record that must name a role holds a role name, never a person.
2. A step that must be independent compares person references, not only roles.
3. A person reference is an opaque hash, kept out of every public record.
4. Where a person check is missing, the page or record says "a second role". It does not say "independent", "a second person" or "validated".
5. An AI session is neither a person nor a validator. It may not supply a person reference.

## What each step checks

| Step | On `main` | With #1585 (0082) | With #1665 (0088) | Still open |
| --- | --- | --- | --- | --- |
| Register a version | role names | no change | also the author's reference; required after the cutover | — |
| Review the change | another role than the author's | no change | also another person, when the author is recorded | — |
| Validate (#527) | another role **and** another person reference, for these exact parameters | the database refuses a person's name or address in a role field | the author reference must be the recorded author | — |
| Promote | another role; a valid validation after the cutover | no change | also another person, when the author is recorded | — |
| Sign off a gate artifact (#186) | another role | no change | no change | person check |
| Record a materiality tier and review date (#526) | a role name | no change | no change | person check, if the owner wants one |
| Start a canary | a role name | no change | no change | person check, if the owner wants one |
| Roll back | a role name | no change | no change | none proposed: a rollback must never wait for a second person |
| Create a rating override (#184) | a role name, reviewed evidence, an approval reference and an end date of at most 90 days. It can only withhold a rating or raise a severity | no change | no change | the approval reference is free text; nothing checks that it exists |
| Revoke a rating override | a role name and a reason | no change | no change | this makes a published rating less strict, and one role can do it alone |

The two pull requests cover different columns of the same records. #1585 keeps people out of role fields. #1665 adds the comparison of people beside the roles. Neither replaces the other, and neither weakens the policy.

**Checked together on 27 December 2026**, by merging both onto `main` at `79c4a56f` in a throwaway copy: `model-people` 33/33, `role-name-guards` 34/34, `model-validation` 94/94, `model-change` 131/131, `model-monitoring` 65/65, `model-history` 111/111, `class-gate` 71/71, `append-only-guards` 46/46, `snapshot` 148/148, `overrides` 121/121, `pit-archive-store` 46/46, `validation-archive` 78/78, `migrations-order` 160/160 and `contract-index` 120/120. `docs/contract-index.json` conflicts with both, because the slots 0079, 0082 and 0088 change from `planned` to `main`: take that change and keep every other line of `main`. `_changelog/185-role-name-guards.md` conflicts between the two: keep the lines of both. #1585 also contains #1571 and goes after it, or replaces it. Both PRs add a migration and wait for the hold on #200.

**What neither can show.** Two accounts of one person give two references. Telling them apart needs the verified identity link (#238). Until then the owner confirms, outside the public record, that the validator and the author are two people.

## Decision packet for the owner (#527)

Decided and not reopened here: a separate person for every tier, both scopes (conceptual soundness and implementation check), 365 days, and no publication without a validator.

| # | Decision or action | Recommendation | If nothing is done |
| --- | --- | --- | --- |
| 1 | Appoint a validator: a person who wrote neither the model nor its parameters | Appoint one person for all classes first. They need to read the model card, reproduce the fixtures and record a pass or a failure. | Every new model stays unpublished. |
| 2 | Record the governance cutover (#526) | Only after 1, and after #1585 and #1665 are merged and applied. Before that, a version could be registered without an author. | The validation rule exists but is not in force. |
| 3 | Legal advice on supervisory model-risk guidance | **Decided on 27 December 2026:** going without it is an accepted risk for now. The [decision record](validation-decision-527.md#evidence-that-was-not-obtained) says what no page may claim meanwhile. | Nothing further is needed for #527. |
| 4 | Gate artifact sign-offs by person | Extend the check of #1665 to them, so that all five sign-offs of #186 are as strong as the validation. | One person with two roles can sign off their own artifact. The validation still needs another person. |
| 5 | A version whose validation later fails or expires | Decide whether it may stay active, and whether a rollback may restore it. Recommended: an expiry warns 60 days ahead and does not switch a model off; a failure halts new publications. | An expired or failed validation blocks only the next promotion. |
| 6 | Who may revoke a rating override | Require another person than the one who created it, as #1665 does for promotion. Nothing outside the tests creates or revokes overrides yet, so this can be settled before the first one. | One role can lift a withheld rating alone. The record of it cannot be changed or deleted. |

### What the validator records

For one version and its exact parameters: scope, evidence reviewed (with at least one independent oracle or reconstruction), findings, outcome and date, through `recordValidation()`. The reference comes from their own account. Nobody else fills it in for them, and an AI session does not fill it in at all.

No validation record, person reference or approval was created while preparing this page.
