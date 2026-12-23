# Independent model validation

Status: draft for review · Contract `model-validation` 0.2.0 · issues #185 and #526. **Policy: #527 decided 2026-12-18 (separate person, every tier) and 2026-12-23 (365 days), see [`validation-decision-527.md`](validation-decision-527.md).**
Code: `worker/lib/model-validation.js` · Storage: migration 0065 (`model_validations`) · Suites: `test/model-validation.mjs`, `test/model-change.mjs`

## Why

Change control (`docs/models/change-control.md`) already separates roles. The reviewer may not be the author (`self_approval`), and the promoter may not be the author (`self_promotion`). Those checks are on role names. #527 points out that with a small team, two roles can be one person, and that nothing records:

- what was validated;
- how independent the validator was;
- which evidence they checked.

This contract records those three things and gives promotion a gate that refuses without them.

## Lifecycle position

```
draft → shadow → canary ──(validation gate)──▶ active → retired / rolled_back
                   ▲                                   │
                   └── validation record (append-only) ┘  bound to the parameter hash
```

The gate runs only on the edge into `active`, the same edge `reviewGateFor` (#526) uses. Shadow and canary stay open, so evidence can be collected before validation.

## The record

One append-only row per validation of one version:

| Field | Rule |
|---|---|
| `version_id`, `params_hash` | The validation is bound to these parameters. If the parameters change, the record is stale (`validation_stale_params`). |
| `author_ref`, `validator_ref` | Opaque `sha256:` references. No names or contacts are stored. They must differ (`validator_is_author`, also a table CHECK). |
| `author_role`, `validator_role` | They must differ. |
| `independence` | One of the four #527 options, weakest first: `second_role`, `separate_person`, `external_reviewer` (needs `engagement_ref`), `review_group` (needs quorum met and `minutes_ref`). |
| `scopes` | Always `conceptual_soundness` and `implementation_check`. Optionally `independent_reconstruction` (needs `reconstruction` evidence). Optionally `outcome_test`, refused unless #249 permits outcome claims. |
| `evidence` | Kind, ref and sha256 for each item. An implementation check needs evidence independent of the code under review (`independent_oracle` or `reconstruction`). Fixtures alone are not enough. |
| `outcome` | `passed`, `passed_with_findings` or `failed`. Anything other than `passed` carries findings, and a pass carries no blocking finding. |
| `statement` | Public wording. Refused: certification, compliance, accreditation, regulator approval, guarantees, and "approved/suitable for lending or underwriting", "credit decision", "investment advice". |
| `valid_until` | Optional earlier expiry. The recorded policy already limits every validation to 365 days (`validation_too_old`). It would be required if a policy set no maximum age for the tier (`validation_expiry_unset`). |

The latest well-formed record governs; at equal times, the later row. A later failure supersedes an earlier pass, and a later pass after a fix clears the failure. Corrections are new rows; nothing is updated or deleted.

## The policy (#527) and fail-closed behaviour

Without a recorded #527 decision, `validationMissing()` returns `validation_policy_unset (#527)` for every version, even when the record is perfect. When recorded, the decision has this shape:

```json
{ "decided": true, "issue": "#527", "decided_by_role": "owner", "decided_at": "…Z",
  "tiers": { "tier_1": { "independence": "…", "scopes": ["…"], "max_age_days": 365 },
             "tier_2": { … }, "tier_3": { … } } }
```

Tiers are the #526 rubric tiers (`model-monitoring.js` `TIERS`). The policy must be monotone: tier_1 requires at least the independence and scopes of tier_2, and tier_2 at least those of tier_3. A stronger independence level satisfies a weaker requirement.

The test fixture policy (tier_1 external with reconstruction, tier_2 separate person, tier_3 second role) is an example for the tests. **It is not the decision.** The decision is in [`validation-policy.json`](validation-policy.json): `separate_person` with conceptual soundness and implementation check for every tier, 365 days at most, and an unpublished model when no validator is available.

## Where it applies

`promote()` (`worker/lib/model-change.js`) calls the gate once the owner has recorded the governance cutover (#526, `model_governance_cutover`). It then applies to every version created at or after the cutover. Earlier versions are exempt, as they are for the #526 review. The admin model view lists the same findings as promotion blockers.

The database refuses the same edge as a backstop: the `model_transitions_validated` trigger requires the latest record to be for exactly these parameters, not failed, not dated in the future and not expired. Independence level, scopes and maximum age are policy, so only the code checks them. If the table is missing, the gate refuses (`validation_store_missing`).

No cutover is recorded in production, and no validation record exists.

An AI session is not a validator. Its output can be evidence; a person who did not author the model records the outcome. The software cannot tell who is behind an opaque reference until references are bound to accounts (#239, #236).

## Card wording

`validationStatement()` gives the one sentence for a card's "Validation status" section. It always says what was *not* done:

- Undecided policy: "Not independently validated: who validates a model is not yet decided (#527). Not validated against outcomes."
- After a pass: "Reviewed by a person who did not author it on 2026-12-02 (conceptual soundness, implementation check); passed. Not validated against outcomes."

## Limitations and prohibited interpretations

- A validation record is an internal governance record. It is not certification or a compliance attestation, it does not authorise regulatory or underwriting claims, and it does not approve any credit decision.
- "Passed" means the named scopes were checked against the named evidence for these parameters. It says nothing about predictive accuracy unless `outcome_test` is in scope and #249 allows it.
- Opaque identity references prove that two records name different people only if the reference scheme is applied honestly. Binding references to accounts is #239 (roles) and #236 (audit).
