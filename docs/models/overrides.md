# Risk overrides (#184, overrides slice)

Code: `worker/lib/overrides.js`. Schema: `migrations/0034_risk_overrides.sql`. Test: `test/overrides.mjs`.

## What an override can do
| Kind | Effect at publication |
|---|---|
| `withhold` | The item is withheld with reason `override_withholding`. The `decide()` input already defined in #178 is used. |
| `cap_dimension` | The named dimension's severity becomes `max(model severity, min_severity)`. If the model is already worse, nothing changes, but the item is still marked. |

No other kind can be stored, so no override can make a rating more favourable. The test checks this over a grid of severities and caps.

Excluding an observation or a source needs features to be recomputed without it (#175). That is a later slice.

## Mandatory fields
Each override must have:
- a scope (subject);
- a `reason_code` from a fixed list, plus a non-blank written reason;
- at least one evidence reference, each of which resolves (below);
- an actor **role** (never a person);
- an approval reference;
- `starts_at`, an `expires_at` after the start, and a `review_by` date within that term.

The database enforces these fields. The library also enforces the governance maximum duration, which is an argument set under #117. With no maximum set, nothing can be stored.

**Evidence must resolve.** Before anything is written, every evidence reference goes through an evidence resolver. The default, `storedEvidence`, reads the evidence store manifest (`evidence_objects`, read only): a reference must exist and be in state `stored`. Otherwise the write is refused with `evidence_unresolved`, naming `evidence_not_found:<ref>` or `evidence_expired:<ref>`. Free-text references no longer pass. The resolver is an argument, so reviewed evidence items can be accepted once they exist; the check itself cannot be switched off (`evidence_check_required`).

## Lifecycle
- **States:** `proposed` (not audited, or not started), `active`, `expiring_soon` (within a window the caller chooses), `expired`, `revoked`.
- **Expiry:** the override stops applying at the first publication at or after `expires_at`. Renewing means recording a new override, because records are append-only.
- **Revocation:** an append-only event, written in one batch with any audit record the audit store supplies. If that audit write fails, nothing is recorded (`revocation_not_recorded`) and the override stays in force. The override stops applying at the next publication.
- **Fail closed:** the override and its audit record are written in one `db.batch`, which D1 runs as one transaction. If the audit write fails, the batch rolls back, no override row exists, and the write reports `override_not_recorded`. Application also joins on the audit row, so an override without one is never in force.

## Audit store
The audit store is swappable. A store is `{ name, statements(db, entry) }`; it returns the prepared statements that go into the same batch as the override (`entry.action` is `create` or `revoke`). The default, `RISK_OVERRIDE_AUDIT`, writes `risk_override_audit` (0034). That table has one row per override, so the default records no revocation. A durable audit chain (S12) is added with `composeAudit(RISK_OVERRIDE_AUDIT, durable)`. The default must stay in the composition, because application joins on `risk_override_audit`. The test uses a stand-in durable table and shows create and revoke records written atomically, and both refused together when the durable part fails.

## Markers
Every item an override touches carries `overrides: [{ override_id, kind, reason_code, expires_at, dimension_key?, min_severity? }]` in the snapshot and item API. Reconstruction (#179) reapplies the recorded caps, so overridden items still reconstruct exactly.

`overrideHistory` lists `override_started`, `override_revoked` and `override_expired` entries per subject.

## Critical conditions (#525)
An override may also name a critical condition (`condition_code`, with its confirming evidence type and a cited evidence reference). The marker then carries `condition_code`, `conditions_version` and `review_by`; markers of overrides without a condition are unchanged. A condition changes no severity, band or legacy value. Vocabulary, states and storage: [critical-conditions.md](critical-conditions.md).

## Exports and the review queue
- `overrideExportFields(item)` gives an export row (JSON or CSV) `overridden`, `override_ids`, `override_kinds`, `override_reason_codes`, `override_expires_at` and the critical-condition fields. The test checks 100% of affected items across three publications. The export builders (`worker/lib/risk-cohort.js` evidence export and the research export page) do not call it yet.
- `toReviewQueueOverrides(listOverrides(...))` maps the console list to the shape the review queue's `overrideExpiryRequests` reads (`id`, `subject_id`, `active`, `expires_at` in ms). Expired overrides stay in the feed so the queue can report that they expired; revoked and unaudited ones do not.

## Not in this slice
- Source documentation and `/api/v1/sources`, and evidence items with stance and counterevidence (#184 items 1–3). These build on the evidence envelope (#194, session 12) and the evidence route (#222).
- Excluding an observation or a source.
- Roles and approval workflow (#117) and the review-queue UI (#116).
- Wiring the export fields into the export builders (see above).
- The audit `at` time is still supplied by the caller.

History: 2026-12-14, evidence resolution, the swappable audit store with audited revocation, export fields and the review-queue adapter (#184); critical conditions (#525).
