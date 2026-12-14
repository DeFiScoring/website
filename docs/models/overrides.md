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
- at least one evidence reference;
- an actor **role** (never a person);
- an approval reference;
- `starts_at`, an `expires_at` after the start, and a `review_by` date within that term.

The database enforces these fields. The library also enforces the governance maximum duration, which is an argument set under #117. With no maximum set, nothing can be stored.

## Lifecycle
- **States:** `proposed` (not audited, or not started), `active`, `expiring_soon` (within a window the caller chooses), `expired`, `revoked`.
- **Expiry:** the override stops applying at the first publication at or after `expires_at`. Renewing means recording a new override, because records are append-only.
- **Revocation:** an append-only event. The override stops applying at the next publication.
- **Fail closed:** the override and its audit row are written in one batch, and only audited overrides apply. If the audit write fails, the override is not in force and the write reports `override_not_recorded`.

## Markers
Every item an override touches carries `overrides: [{ override_id, kind, reason_code, expires_at, dimension_key?, min_severity? }]` in the snapshot and item API. Reconstruction (#179) reapplies the recorded caps, so overridden items still reconstruct exactly.

`overrideHistory` lists `override_started`, `override_revoked` and `override_expired` entries per subject.

## Critical conditions (#525)
An override may also name a critical condition (`condition_code`, with its confirming evidence type and a cited evidence reference). The marker then carries `condition_code`, `conditions_version` and `review_by`; markers of overrides without a condition are unchanged. A condition changes no severity, band or legacy value. Vocabulary, states and storage: [critical-conditions.md](critical-conditions.md).

## Not in this slice
- Source documentation and `/api/v1/sources`, and evidence items with stance and counterevidence (#184 items 1–3). These build on the evidence envelope (#194, session 12) and the evidence route (#222).
- Excluding an observation or a source.
- Roles and approval workflow (#117) and the review-queue UI (#116).
- Exports beyond the snapshot API.
