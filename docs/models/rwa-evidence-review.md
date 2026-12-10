# RWA off-chain evidence review procedure (#190)

This procedure governs how risk research records the dated evidence that the RWA class model (`docs/models/cards/rwa.md`) reads. The rules marked **(enforced)** are checked by `worker/lib/class-rwa.js` and fixture-proven in `test/class-rwa.mjs`. The others are procedure, waiting on the review queue (#116) and reviewer roles (#117).

Reviewer findings record what documents say. They are not legal advice, and they do not determine anyone's legal or regulatory standing.

## 1. Intake
1. The subject must have a registry entry with class `rwa`, a covered structure, and an issuer **entity id** (#110). Without an issuer entity the subject stays `unassigned`; a name is never enough **(enforced)**.
2. The offering documents must be accessible to the reviewer; otherwise the subject is excluded as `no_offering_documents` **(enforced)**.
3. Subjects come only from a reviewed dossier. An empty feed with no holdings selects no subject, and there is no default subject **(enforced: `selectSubjects`)**.

## 2. Evidence items
Each item records:
- `id` and `subject_id`;
- `factor`: one of the six groups;
- `document_ref` and `document_date`;
- `source_class`: issuer filing, attestation, node read, indexer or curated research;
- `reviewers`;
- `finding`;
- `material` (true or false).

An item is not usable if any of these hold **(enforced)**:
- it is about another subject;
- it is dated after the as-of;
- it has no document reference.

## 3. Required documents per factor
| Factor | Minimum evidence |
|---|---|
| legal_claim | Offering document or prospectus section naming the instrument, what the token represents and the holder's ranking |
| issuer_custodian | Custody agreement or offering document naming custodian(s), transfer agent and administrator |
| nav_valuation | Latest administrator NAV report, or on-chain NAV feed read, with valuation time, and the valuation frequency (and any publication lag) the offering documents disclose |
| reserve_attestation | Latest attestation or audit report: attestor, date and scope |
| settlement | Subscription and redemption terms: cycle, cut-offs, permitted counterparties |
| gates_recourse | Gate and suspension rights, minimums and fees, recourse on default; any recorded gate events |

A factor with no usable item is `undocumented`, and the overall rating is withheld **(enforced)**.

## 4. Reviewer checklist
- The document belongs to this subject (contract address and legal entity match the registry).
- The document date and the valuation or attestation date are recorded separately.
- Roles are recorded as entity ids, and the reviewer notes where issuer and custodian are the same entity (the independence flag is **enforced** from the ids).
- The finding is recorded in the vocabulary of the parameter document (for example, `position` for legal claim and `type` for attestation).
- Size figures are recorded for display only.

## 5. Second reviewer
A finding marked `material` needs two distinct reviewers. Until a second reviewer signs it, the factor is insufficient and the subject is `review_pending` **(enforced)**. At least the legal-claim finding is material.

## 6. Review dates and expiry
Each dossier records `reviewed_at`, `next_review_at` and its reviewers. Past `next_review_at`, the subject reads `review_expired`:
- within the grace period, it is still rated with confidence lowered one step;
- past the grace period, it is withheld **(enforced)**.

NAV and attestation ages have their own two limits each **(enforced)**. All limits are null in `docs/models/classes/rwa/params.draft.json` until measured.

## 7. Counterevidence
A document that contradicts a recorded item is filed as an item with `contradicts: <id>`. The factor becomes `evidenced_with_counterevidence`. **(enforced)**
- **Unresolved:** the factor is conflicting and the rating is withheld (`sources_in_conflict`).
- **Resolved:** a resolution needs two distinct reviewers. Once resolved, the factor is assessed with confidence lowered one step.

Counterevidence items will use #184 evidence objects once that schema lands on main.

## 8. Not covered yet
- Importing `assets/data/rwa-provenance.json` as curated-review evidence (#184).
- The review-queue UI (#116).
- Reviewer roles and authentication (#117).
- Live attestation or oracle integrations (#114).
- The secondary-market trade-size ladder.
