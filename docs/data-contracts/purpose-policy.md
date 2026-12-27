# Wallet-feature purpose binding (#745)

Status: **connected to the `/v2` channels, which are not deployed**. Synthetic cases only. No production store of authorizations exists yet, so production customer reads on these channels are refused. Policy identifier: `purpose-policy/1.0.0`.

Code: `worker/lib/purpose-policy.js`, `worker/lib/purpose-gate.js`. Tests: `test/purpose-policy.mjs`, `test/purpose-gate.mjs`. Fixture: `test/fixtures/purpose-policy/cases.json`.

A public transaction does not establish who owns a wallet. It also gives no permission to profile a person. `decide(request, ctx)` is the one decision boundary. Reads, report jobs, the partner API and AI tool requests all call it with the same inputs and get the same answer.

## Stages

| Stage | What it is | Can it change? |
|---|---|---|
| `chain_observation` | A fact read from a chain (tx, event, amount) | Immutable; a dispute never edits it |
| `behavior_feature` | A computed feature over observations | Recomputed per model version |
| `entity_hypothesis` | A claim that a wallet belongs to a person or entity | Has a link state (below) |
| `assessment` | A score or review built on features and hypotheses | Suspended while a label it depends on is disputed |
| `downstream_action` | A credit, access or marketing decision | Never made here (`unsupported_decision`) |

## Link states

| State | Reached by |
|---|---|
| `unlinked` | No claims |
| `possibly_linked` | Any suggestive claim (`behavior_similarity`, `shared_ownership_guess`, `model_score`, `cluster_heuristic`) at any confidence, or a verifying claim for another use |
| `verified_for_use` | A `signed_message` or `owner_attestation` bound to exactly the requested purpose |
| `contradicted` | Any contradicting claim; this overrides verification |
| `restricted` | Any restriction; this overrides everything |

Similar behaviour, shared-ownership guesses and high model confidence never upgrade identity by themselves.

## Purposes

| Purpose | Enabled | Identity context | Grant needed | Subject types |
|---|---|---|---|---|
| `protocol_monitoring` | yes | none | no | protocol, asset, deployment |
| `customer_portfolio_analysis` | yes | yes | yes | wallet, portfolio |
| `counterparty_diligence` | **no**, pending qualified review | — | — | — |
| `natural_person_credit` | **no**, pending qualified review | — | — | — |
| `marketing` | **no**, pending qualified review | — | — | — |

A disabled purpose cannot be enabled by a grant, a role or a plan tier. Plan tier is not an input to `decide()`: Pro grants no purpose.

## Grant (authorization decision)

A grant binds all ten of the following. If any one is missing, the grant is not a decision, and the request is denied with `no_authorization_decision`.

- `tenant`
- `subjects` (the authorized subject set)
- `purpose`
- `recipient`
- `expires_at`
- `decision_maker`
- `basis` (evidentiary basis)
- `role`
- `review`
- `challenge_route`

Reuse under any other tenant, subject or recipient is `unapproved_reuse`.

A subject set that is not an array is `bad:subjects`, so the grant is not a decision. A `grants` context that is not an array counts as no grants. In both cases `decide()` returns `no_authorization_decision`; it does not throw.

The role decision is injected as `ctx.roleAllows(role, action)`. It stays injected until the #239 role model merges. While no role decision is present, requests are denied with `role_denied`.

## Typed denials

`unknown_purpose` · `unknown_action` · `unknown_channel` · `invalid_subject` · `purpose_disabled_pending_review` · `unsupported_decision` · `action_not_in_purpose` · `subject_type_not_in_purpose` · `identity_not_permitted` · `no_authorization_decision` · `unapproved_reuse` · `authorization_expired` · `role_denied` · `identity_not_verified_for_use` · `restricted` · `suspended_by_dispute`

Purposes, actions, link entries and field-policy stages are looked up as own properties only. An inherited name such as `__proto__`, `constructor` or `toString` is `unknown_purpose` or `unknown_action`. It is never `purpose_disabled_pending_review`, which would imply that the purpose exists. The audit record stores `unknown` for such a name, not the name itself.

A denial carries only the code, the policy version and the channel, plus the challenge route for a dispute. It never carries the address, tenant, account, subject or link state. The test checks this on every denial in the fixture.

## Audit record

`auditRecord(request, decision)` has nine keys: `policy_version`, `at`, `purpose`, `action`, `channel`, `allowed`, `code`, `grant_id` and `challenge_ref`. It records no subject, tenant, account or address.

## Fields and retention

`FIELD_POLICY` is frozen to the leaves: every purpose, every stage record and every `fields` array. A consumer that pushes a field or edits `retention_days` changes nothing that `project()`, `permittedFields()` or `retentionDays()` return.

| Purpose | Stage | Permitted fields | Retention |
|---|---|---|---|
| protocol_monitoring | chain_observation | chain_id, block, tx_hash, contract, event, amount | 400 d |
| protocol_monitoring | behavior_feature | feature_id, window, value, subject_ref | 400 d |
| protocol_monitoring | assessment | assessment_id, subject_ref, model_version, value, status | 730 d |
| customer_portfolio_analysis | chain_observation | chain_id, block, tx_hash, contract, event, amount | 90 d |
| customer_portfolio_analysis | behavior_feature | feature_id, window, value, subject_ref | 90 d |
| customer_portfolio_analysis | entity_hypothesis | hypothesis_id, link_state, basis_ref | 30 d |
| customer_portfolio_analysis | assessment | assessment_id, subject_ref, model_version, value, status | 90 d |

- Any other stage and purpose combination permits nothing, with no retention.
- `downstream_action` permits nothing for any purpose.
- No purpose permits a sensitive-inference field (`SENSITIVE_FIELDS`): name, email, phone, IP, geolocation, nationality, age, gender, religion, health, political view, sexual orientation, income, creditworthiness or ethnicity.
- **Owner decision (2026-12-16):** the retention figures above are approved as the product's retention. They are recorded here, not yet enforced, because no handler or storage job uses them.

## Where it is asked

`purposeAllows` in `worker/lib/ratings-v2.js` asks once per read, after tenant, scope and book are settled and before quota is charged. `purposeGate` in `worker/lib/purpose-gate.js` turns the question into one `decide()` call.

| Outside channel | Policy channel | Action |
|---|---|---|
| REST key: rating | `partner_api` | `read_assessment` |
| REST key: evidence | `partner_api` | `read_chain_fact` |
| REST key: stress | `partner_api` | `compute_feature` |
| AI tool: same three, report status, portfolio tools | `ai_tool` | same three; `read_assessment` for the last two |
| Batch run, and each read of a stored batch row | `report_job` | `export_assessment` |

- **The purpose follows the kind.** Asset and protocol are `protocol_monitoring`. Wallet, position and book are `customer_portfolio_analysis`. No request can name a purpose, action or channel.
- **The recipient** is the AI host, or the tenant for its own key. An authorization for one does not cover the other.
- **A denial** is 403 `purpose_denied`. REST adds `reason`, the policy's code. Nothing is charged. When every book is refused, the AI portfolio list is an error, not an empty list.
- **No clear answer** is 503 `purpose_unavailable`: the policy throws, returns anything but a decision, or its audit record cannot be stored. A batch pauses.
- **No policy in production** refuses customer data. Public asset and protocol ratings are still served. Only the fixture store may run without a policy.
- **Another tenant's subject** stays 404, and the policy is not asked.

Not connected: the site's own member pages (channel `read`), the retention figures, and a production store of authorizations.

## Synthetic purpose-by-action matrix

The test renders this table from its own run, and it fails if the table drifts. Every row gives the same result on `read`, `report_job`, `partner_api` and `ai_tool`.

<!-- matrix:start -->
| Case | Purpose | Action | Result (all four channels) |
|---|---|---|---|
| `pa_read_book_x` | customer_portfolio_analysis | read_assessment | allowed |
| `pa_export_book_x` | customer_portfolio_analysis | export_assessment | allowed |
| `pa_portfolio_x` | customer_portfolio_analysis | read_assessment | allowed |
| `pa_book_y` | customer_portfolio_analysis | read_assessment | `unapproved_reuse` |
| `pa_other_tenant` | customer_portfolio_analysis | read_assessment | `unapproved_reuse` |
| `pa_other_recipient` | customer_portfolio_analysis | read_assessment | `unapproved_reuse` |
| `pa_book_y_pro` | customer_portfolio_analysis | read_assessment | `unapproved_reuse` |
| `marketing_x` | marketing | read_assessment | `purpose_disabled_pending_review` |
| `marketing_x_pro` | marketing | read_assessment | `purpose_disabled_pending_review` |
| `underwriting_x` | natural_person_credit | read_assessment | `purpose_disabled_pending_review` |
| `diligence_x` | counterparty_diligence | read_assessment | `purpose_disabled_pending_review` |
| `credit_decision_x` | customer_portfolio_analysis | credit_decision | `unsupported_decision` |
| `access_decision_x` | customer_portfolio_analysis | access_decision | `unsupported_decision` |
| `marketing_decision_x` | customer_portfolio_analysis | marketing_decision | `unsupported_decision` |
| `protocol_only` | protocol_monitoring | read_assessment | allowed |
| `protocol_wallet` | protocol_monitoring | read_assessment | `identity_not_permitted` |
| `unknown_purpose` | risk_appetite | read_assessment | `unknown_purpose` |
| `unknown_action` | customer_portfolio_analysis | score_person | `unknown_action` |
| `expired` | customer_portfolio_analysis | read_assessment | `authorization_expired` |
| `hypothesis_suggestive` | customer_portfolio_analysis | read_hypothesis | `identity_not_verified_for_use` |
| `hypothesis_verified` | customer_portfolio_analysis | read_hypothesis | allowed |
| `hypothesis_other_use` | customer_portfolio_analysis | read_hypothesis | `identity_not_verified_for_use` |
| `hypothesis_contradicted` | customer_portfolio_analysis | read_hypothesis | `identity_not_verified_for_use` |
| `restricted` | customer_portfolio_analysis | read_assessment | `restricted` |
| `disputed_assessment` | customer_portfolio_analysis | read_assessment | `suspended_by_dispute` |
| `disputed_export` | customer_portfolio_analysis | export_assessment | `suspended_by_dispute` |
| `disputed_chain_fact` | customer_portfolio_analysis | read_chain_fact | allowed |
| `auditor_export` | customer_portfolio_analysis | export_assessment | `role_denied` |
| `auditor_read` | customer_portfolio_analysis | read_assessment | allowed |
<!-- matrix:end -->

## Unresolved decisions (for #544 and #545)

These stay open. Nothing here is a ruling.

1. **Jurisdiction (#544).** For each jurisdiction, does a portfolio assessment of a pseudonymous wallet count as profiling of a natural person once it is `verified_for_use`? This decides whether `customer_portfolio_analysis` needs a stated lawful basis per region beyond the grant's `basis`.
2. **Jurisdiction (#544).** Does any jurisdiction require a shorter maximum, or a minimum, for any stage? The owner-approved figures apply unless legal review under #544 says otherwise.
3. **Jurisdiction (#544).** Does a challenge route have a statutory response time? `challenge_route` is an identifier only.
4. **Product (#545).** Should counterparty diligence ever be offered, and for which entity types only (no natural persons)? It needs the separate qualified review before any grant can enable it.
5. **Product (#545).** Natural-person credit and marketing are disabled. Should they become permanently excluded, or stay pending review?
6. **Product (#545).** Which roles (#239) may export as opposed to only read? The fixture's analyst and auditor table is a stand-in.
7. **Product (#545).** Which evidence kinds verify identity beyond `signed_message` and `owner_attestation`, if any?

## Exclusions

- No compliance claim and no predictive-credit claim follows from a passing test.
- No live profiling, external RPC or production data is used.
- Not wired into handlers. Integration waits on #239 (roles) and #156 (subject binding), which are both still open. The retention figures are owner-approved (2026-12-16).
