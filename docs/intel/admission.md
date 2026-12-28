# Intel knowledge admission (INT-025, DeFiScoring/website#1093)

Status: **proposed**. Contract `intel.admission-state.v1`, version `1`.

This is part of the internal engineering-intelligence system only. It is not a customer-facing feature, holds no customer data, and is not part of the published site (`tools/` is excluded from the site build).

- Code: `tools/intel/lib/admission.mjs`. It is pure: no I/O, no clock, no import from `worker/`.
- Contract: `tools/intel/contracts/admission-state.v1.json`
- Tests: `test/intel-admission.mjs`, offline, with synthetic identities and digests.

```
node --no-warnings --import ./test/lib/net-guard.mjs test/intel-admission.mjs
```

## What it decides

An artifact or derived fact becomes knowledge only after an independent reviewer approves it. Approval is bound to its content digest and the evidence it rests on. The architecture places this step between quarantine/processing and signed releases (see `docs/intel/architecture.md`, step 5, and threats T06 and T07).

## States and commands

```
quarantine ──promote──▶ candidate ──open_review──▶ review ──approve──▶ approved ──revoke──▶ revoked
     │                     ▲  │                      │  │
     │                     └──┴────── revise ────────┘  │
     └────────── reject ──────┴─────── reject ──────────┴──▶ rejected
```

| Command | From | To | Who |
|---|---|---|---|
| `submit` | (none) | `quarantine` | processor |
| `promote` | `quarantine` | `candidate` | processor |
| `open_review` | `candidate` | `review` | reviewer |
| `revise` | `candidate`, `review` | `candidate` | processor |
| `approve` | `review` | `approved` | reviewer |
| `reject` | `quarantine` (processor or reviewer); `candidate`, `review` (reviewer) | `rejected` | processor, reviewer |
| `revoke` | `approved` | `revoked` | reviewer |

- `rejected` and `revoked` are terminal; nothing reopens them. A corrected artifact is submitted as a new subject. `promote` and `approve` are refused with `duplicate-subject` while another item for the same subject id (under any kind), or for an id the crosswalk resolves to the same identity, is rejected or revoked.
- Default deny: any other command, state or role is refused.

## Rules

- **Evidence.**
  - `promote`, `revise` and `approve` cite at least one `{ kind, digest }`, where the digest is `sha256:<64 hex>`.
  - A citation is never free text. Extra fields are refused, so a log line or test name can reach admission only as a digest of quoted evidence (T06).
- **Rationale.** `approve`, `reject` and `revoke` need a rationale. A rationale that looks like secret material is refused and not logged.
- **Independence.** On `open_review`, `approve`, a reviewer `reject` and `revoke`, the reviewer's id must not be:
  - the submitter (`self-approval`);
  - any processor that acted on the item;
  - anyone in `reviewer_must_not_be` (`reviewer-not-independent`).

  Ids compare case-insensitively, and one party under
  two names is one party: `agent@v2`, `agent:agent`, `reviewer:agent` and `agent` are the same (`identity.mjs`).
- **Digest binding.** `approve` names the digest it approves. `revise` changes the digest and clears the review, so an approval of the old digest is refused with `digest-mismatch` (T07).
- **Data class.** Only `ci-public`, `ci-internal` and `knowledge-candidate` may leave quarantine. `restricted` and `customer-data` never do.
- **Gates, injected and default deny.** A missing gate refuses; a gate that throws or answers anything but the exact success value denies.

  | Gate | Before | Checks | Refusal |
  |---|---|---|---|
  | `evidenceCollected(evidence)` | `promote`, `revise`, `approve` | `{ collected: true }`: each cited digest is a staged or admitted `ei_evidence` row of the cited kind | `evidence-not-collected`; `evidence-check-unavailable` if not wired |
  | `resolveIdentity(subject)` | `promote` | `{ status: "resolved" }` from the INT-022 crosswalk | `identity-unresolved`; `identity-check-unavailable` if not wired |
  | `rightsPermit(subject, uses, at)` | `approve` | `{ permitted: true }` from INT-023 for `storage`, `indexing` and `rag` | `rights-not-permitted`; `rights-check-unavailable` if not wired |
  | `authorizeDecision(ctx)` (optional) | every reviewer command | INT-026's scoped reviewer authorization | `reviewer-not-authorized` |

## Submission

The shape was coordinated with INT-039 (#1183):

```json
{ "contract": "intel.admission-state.v1",
  "subject": { "kind": "repair-pattern", "id": "…", "digest": "sha256:…", "data_class": "knowledge-candidate" },
  "initial_state": "quarantine",
  "submitter": { "role": "collector", "id": "…" },
  "evidence": [{ "kind": "…", "digest": "sha256:…" }],
  "reviewer_must_not_be": ["…"] }
```

- `submitter` is required: it is the identity independence is measured against.
- No other field is accepted.
- The item id is `adm_` plus 32 hex characters of `sha256(canonicalJson({kind, id}))`, so there is one item per kind and subject id. A subject under two kinds is two items, but see `duplicate-subject` above.

## Audit trail

- Every command is appended to the log, whether applied or refused. A refusal carries `to: null`.
- Each entry has `seq`, `prev` and `hash`, where `hash` is the sha256 of the canonical entry without `hash`.
- A refused entry never echoes an unrecognised command, item id or rationale.
- **`verifyAudit(log)`** re-checks:
  - the chain, the sequence and the time order;
  - that every applied transition is legal and made by an allowed, independent actor;
  - that every applied entry carries what its command needs: evidence, rationale, an admissible class, a changed or matching digest, and the identity and rights answers.

  A log whose hashes were all recomputed after an edit is still caught when the edit breaks a rule. Three things it cannot show: an end that was cut off, whether a gate answer was true, and whether the optional INT-026 gate was wired (a release build asks for that one). For the first, compare with a head recorded elsewhere: `createKnowledge({ recorded })` ([log-heads.md](log-heads.md)), or the previous release (`docs/intel/releases.md`).
- **`replay(log)`** rebuilds byte-identical state and refuses a log that does not verify.
- **`auditTrail(adm, item_id)`** lists one item's entries.

## Records for consumers and D1

`admissionRecord(adm, item_id)` returns `{ contract, item_id, id, kind, digest, data_class, state, submitter, reviewer, decided_at, evidence, audit_seq, audit_hash }`.

- Approved items are emitted as `state: "admitted"`. This matches INT-019's `ei_admission_decisions` and the provisional consumers already on `main`: `tools/intel/memory/negative-knowledge.mjs` `verifyAdmission`, and the repair-replay and rejected-solution contracts.
- `D1_DECISION` maps `approved → admitted`, `rejected → rejected` and `revoked → revoked`.
- `d1DecisionRows()` gives the reviewer decisions in the contiguous `seq` form the migration's triggers require.

## Reason codes

`applied`, `malformed-command`, `unknown-command`, `invalid-time`, `time-went-backwards`, `invalid-actor`, `unknown-item`, `duplicate-subject`, `invalid-submission`, `data-class-not-admissible`, `illegal-transition`, `terminal-state`, `role-not-allowed`, `evidence-required`, `invalid-evidence`, `evidence-not-collected`, `evidence-check-unavailable`, `evidence-incomplete`, `rationale-required`, `rationale-contains-secret`, `self-approval`, `reviewer-not-independent`, `digest-mismatch`, `digest-unchanged`, `identity-unresolved`, `identity-check-unavailable`, `rights-not-permitted`, `rights-check-unavailable`, `reviewer-not-authorized`.

## Limitations

- **The library keeps nothing.** `tools/intel/lib/knowledge.mjs` saves the log to `ei_event_log`, and the review endpoint of `intel-engine` calls it ([pipeline.md](pipeline.md)). That log is the record of every decision.
- **What an approval changes in D1.** The cited `ei_evidence` rows become `admitted`, in the same transaction. Their source then stays in quarantine storage past 14 days, if the approval came before that: after a longer review the source is already gone, and only the evidence object is left, and damage to them is critical. `ei_candidates`, `ei_candidate_evidence`, `ei_admission_decisions`, `ei_releases` and `ei_release_members` are not written: they would repeat what the log and the signed manifests say.
- **Identity is a parameter.** `actor` is whatever the caller passes. The caller must derive it from the authenticated principal (INT-004 `authorize()`, INT-026); the machine checks roles and independence, not authentication.
- **Rights are checked at approval time only.** A later revocation in INT-023 does not change an approved item by itself; INT-029 propagates revocations.
