# Intel reviewer authorization and separation of duties (INT-026, DeFiScoring/website#1094)

Status: **proposed**, pending independent review. Contract `intel.reviewer-authz.v1`, version `1`. The owner confirmed the four roles and their scopes on 2026-12-22.

This is part of the internal engineering-intelligence system only. It is not customer-facing and holds no customer data. `tools/` is not published by the site build.

- Code: `tools/intel/lib/reviewer-authz.mjs`. It is pure: no I/O, no clock, no import from `worker/`.
- Contract: `tools/intel/contracts/reviewer-authz.v1.json`. It holds names and scopes only, with no person, token or secret.
- Tests: `test/intel-reviewer-authz.mjs`, offline, with synthetic people. It implements threat `NT-T07-a`.

```
node --no-warnings --import ./test/lib/net-guard.mjs test/intel-reviewer-authz.mjs
```

## Two layers

1. **Service layer (INT-004, unchanged).**
   - `authorize()` in `tools/intel/lib/identities.mjs` must allow the `reviewer` service identity to perform `admission.decide` on `intel-admission` in an `intel-*` environment.
   - The credential must be live: `INTEL_REVIEWER_TOKEN`, a 30-day rotation, not revoked.
   - This proves the call came through the reviewer channel, the protected GitHub environment `intel-review`.
2. **Person layer (this module).** A named person needs a live grant of a scoped role that covers:
   - the command (`open_review`, `approve`, `reject`, `revoke`);
   - the item's knowledge kind;
   - its data class.

`reviewerGate()` returns the hook INT-025's state machine calls before every reviewer command (`authorizeDecision`). The state machine keeps its own independence checks. This gate repeats them, so neither layer alone lets a submitter or processor decide.

## Role matrix

Rendered from the contract by `roleMatrixMarkdown`. The test fails if this table and the contract differ. Every cell marked "—" is denied, and so is any kind not listed (`unknown-kind`).

<!-- intel-role-matrix:start -->
| Kind | `engineering-reviewer` | `financial-reviewer` | `security-reviewer` | `revocation-reviewer` |
| --- | --- | --- | --- | --- |
| `repair-pattern` | open_review, approve, reject | — | — | revoke |
| `rejected-solution` | open_review, approve, reject | — | — | revoke |
| `regression-fixture` | open_review, approve, reject | — | — | revoke |
| `failure-fingerprint` | open_review, approve, reject | — | — | revoke |
| `test-mapping` | open_review, approve, reject | — | — | revoke |
| `finmath-method` | — | open_review, approve, reject | — | revoke |
| `risk-methodology` | — | open_review, approve, reject | — | revoke |
| `chain-accounting-rule` | — | open_review, approve, reject | — | revoke |
| `security-finding` | — | — | open_review, approve, reject, revoke | revoke |
| data classes | ci-public, ci-internal, knowledge-candidate | ci-public, knowledge-candidate | ci-internal, knowledge-candidate | ci-public, ci-internal, knowledge-candidate |
<!-- intel-role-matrix:end -->

- No role covers `restricted` or `customer-data`; the contract validator refuses a role that tries.
- There are no wildcards: a new knowledge kind needs a contract change and review.
- Only `revocation-reviewer` (any kind) and `security-reviewer` (security findings) may revoke. `revocation-reviewer` never admits.

## Separation of duties

| Rule | Refusal |
|---|---|
| The reviewer is not the item's submitter (ids compare case-insensitively; `jane`, `github:jane`, `reviewer:jane`, `jane@v2` and the numbered GitHub noreply address of `jane` are one party) | `self-approval` |
| The reviewer is not a processor that acted on the item, nor named in `reviewer_must_not_be` | `separation-of-duties` |
| A reviewer never also holds `release-signer`, `collector-operator` or `processor-operator` (the people-level form of the INT-004 `separation_of_duties` pairs) | `conflicting-duties` (registry invalid, and the decision is refused) |
| Only the `reviewer` role decides | `not-a-reviewer` |
| The processor identity cannot approve, under either role | INT-025 `role-not-allowed` / `reviewer-not-independent` |
| An approval of a superseded digest | INT-025 `digest-mismatch` |

`rights-steward` (INT-023) is not a conflicting duty: recording a licence does not supply or store the artifact.

## Registry of grants

`{ version: 1, grants: [{ id, roles, duties?, granted_by, granted_at, expires_at, revoked_at? }] }`, checked by `validateRegistry`:

- there is no self-grant, and the grantor holds no reviewer role (the owner's designate grants);
- a grant expires within `max_grant_days` (90), and `revoked_at` ends it early;
- unknown roles, unknown fields and duplicate ids are refused.

`reviewerGate()` checks the registry on every call. While it is invalid, every decision is refused and recorded as `registry-invalid`.

The real registry is owner-held configuration outside the repository. Granting reviewers is an owner action. The tests use only synthetic registries.

## Decision order and reasons

1. Request shape: `malformed-request`.
2. Actor role: `not-a-reviewer`.
3. INT-004 service authorization: `service-identity-denied`, with `detail` set to the INT-004 reason, e.g. `credential-expired`, `key-revoked`, `production-resource`.
4. Grant: `unknown-reviewer`, `grant-revoked`, `grant-not-yet-valid`, `grant-expired`, `conflicting-duties`.
5. Separation: `self-approval`, `separation-of-duties`.
6. Scope: `unknown-kind`, `out-of-scope`.
7. `allowed`, naming the role that allowed it.

## Audit

- `reviewerGate()` cannot be built without an audit log, and it records every decision, allowed or refused, before returning it.
- Each entry has `seq`, `prev`, `at`, `command`, `item_id`, `digest`, `actor_id`, `key_id`, `allow`, `reason`, `role`, `detail` and `hash`.
- No credential value, rationale or item content is logged.
- `verifyAuthzAudit()` finds an edited, removed or reordered entry.
- Together with INT-025's own log, each approval has two independent records: the state change, and the authorization that allowed it.

## Known gap: one approver (2026-12-22)

A read-only settings audit, supplied by the owner on 2026-12-22, found:

- `intel-collector`, `intel-review`, `intel-release` and `intel-production` all have the same single required reviewer, the owner.
- "Prevent self-review" is off on all four, so whoever starts a run can also approve it.
- All four deploy from `main` only, and administrators cannot bypass their protection rules.
- `intel-review` and `intel-release` hold no secrets yet.

GitHub therefore does not separate the duties today. The owner chose to document this and keep the checks strict; it is **not** an exception to them:

- One person cannot be the grantor and a reviewer (`validateRegistry` refuses it), nor a reviewer and the release signer (`conflicting-duties`).
- So, with the reviewer gate in place, nothing can be admitted or released until a second, independent person exists. Do not work around this with a second account or id for the same person: the code compares ids and cannot detect that.

To close the gap, the owner:

1. adds an independent person as the required reviewer on `intel-review`, and grants them a reviewer role; the owner stays grantor and release signer;
2. turns on "Prevent self-review" on `intel-review`;
3. turns it on for `intel-release` too, once someone other than the person who starts a release run can approve it. With a sole approver who also starts the run, it would block every release.

## Limitations

- **Fixed catalogue.** The kinds come from producers already on `main` (INT-037 to INT-045 and INT-056/057); a new kind needs a contract change.
- **The registry is not provisioned.** Nothing here creates or reads a real grant, token or GitHub environment.
- **Person identity is supplied by the caller.** The deployment must bind `actor.id` to the authenticated GitHub approver, the protected-environment reviewer. That binding is INT-005 and INT-013 wiring and is not in this PR.
