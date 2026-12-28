# Risk overrides (#184, overrides slice)

Code: `worker/lib/overrides.js`. Schema: `migrations/0034_risk_overrides.sql`. Test: `test/overrides.mjs`.

## What an override can do
| Kind | Effect at publication |
|---|---|
| `withhold` | The item is withheld with reason `override_withholding`. The `decide()` input already defined in #178 is used. |
| `cap_dimension` | The named dimension's severity becomes `max(model severity, min_severity)`. If the model is already worse, nothing changes, but the item is still marked. The overall rating is held to `min_severity` too (below). |

No other kind can be stored, so no override can make a rating more favourable. The test checks this over a grid of severities and caps.

**The floor binds the overall rating (#525).** While a cap is in force, the overall severity is never below its `min_severity`, and the band never below the band of that value. This holds when:

- the named dimension is not assessed, or the model version does not declare it;
- the version averages its dimensions and this one is not among the non-compensating ones;
- hysteresis would keep the previous, more favourable band.

The highest floor in force is stored as `override_floor` in the item's decision inputs. Items published before it existed have no such key and reconstruct as published. A floor never creates a rating: a subject with a required dimension missing stays withheld.

Excluding an observation or a source needs features to be recomputed without it (#175). That is a later slice.

## Mandatory fields
Each override must have:
- a scope (subject);
- a `reason_code` from a fixed list, plus a non-blank written reason;
- at least one evidence reference, each of which resolves (below);
- an actor **role** (never a person);
- an approval reference;
- `starts_at`, an `expires_at` after the start, and a `review_by` date within that term.

The database enforces these fields. The library also enforces the governance maximum duration, an argument set under #117. The owner set it to **90 days** on 2026-12-16; it is exported as `OVERRIDE_MAX_SECONDS`, and callers pass it explicitly. A caller that passes no maximum stores nothing.

**Dates must parse (#184 A1).** `createOverride` refuses a `starts_at`, `expires_at` or `review_by` that is not an ISO 8601 date or instant (`starts_at_required`, `expiry_required`, `review_by_required`), and an expiry not after the start (`expiry_not_after_start`). The reason must be non-blank text (`reason_text_required`).

The 0034 date CHECKs compare `julianday()` values. `julianday('never')` and `julianday('')` are NULL, and a CHECK whose expression is NULL passes, so a row written by hand with such a date is stored. The library fails closed on such a row: `overrideState` returns `expired`, `activeOverrides` never applies it, `listOverrides` adds `state_reason: 'override_dates_invalid'`, and `overrideHistory` records `override_dates_invalid` instead of a start. An unreadable evaluation instant is treated the same way.

Migration `0048_override_conditions.sql` refuses such a row at the database:

```sql
CREATE TRIGGER IF NOT EXISTS risk_overrides_dates_parse BEFORE INSERT ON risk_overrides
WHEN julianday(NEW.starts_at) IS NULL OR julianday(NEW.expires_at) IS NULL OR julianday(NEW.review_by) IS NULL
BEGIN
  SELECT RAISE(ABORT, 'risk_overrides: override_dates_invalid (starts_at, expires_at and review_by must be dates)');
END;
```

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

`overrideHistory` lists `override_started`, `override_revoked` and `override_expired` entries per subject, and `override_dates_invalid` for a row whose dates cannot be read.

## Critical conditions (#525)
An override may also name a critical condition (`condition_code`, with its confirming evidence type and a cited evidence reference). The marker then carries `condition_code`, `conditions_version` and `review_by`; markers of overrides without a condition are unchanged. A condition changes no severity, band or legacy value. Vocabulary, states and storage: [critical-conditions.md](critical-conditions.md).

## Exports and the review queue
- `overrideExportFields(item)` gives an export row (JSON or CSV) `overridden`, `override_ids`, `override_kinds`, `override_reason_codes`, `override_expires_at` and the critical-condition fields. The test checks 100% of affected items across three publications. The cohort evidence export (`worker/lib/risk-cohort.js`) calls it.
- The asset evidence file (`assets/js/research-export.js`, JSON and CSV, from the page and from `/api/v1/assets/{id}/evidence?format=`) lists each marker with its kind, reason code, expiry and, for a cap, the dimension and minimum severity. `rating.overrides.state` is `applied`, `none`, or `not_reported` when the snapshot does not carry the field.
- `toReviewQueueOverrides(listOverrides(...))` maps the console list to the shape the review queue's `overrideExpiryRequests` reads (`id`, `subject_id`, `active`, `expires_at` in ms). Expired overrides stay in the feed so the queue can report that they expired; revoked and unaudited ones do not.

## Not in this slice
- Source documentation and `/api/v1/sources`, and evidence items with stance and counterevidence (#184 items 1–3). These build on the evidence envelope (#194, session 12) and the evidence route (#222).
- Excluding an observation or a source.
- Roles and approval workflow (#117) and the review-queue UI (#116).
- The audit `at` time is still supplied by the caller.

History: 2026-12-16, unparseable dates fail closed and the proposed date trigger (#184 A1). 2026-12-14, evidence resolution, the swappable audit store with audited revocation, export fields and the review-queue adapter (#184); critical conditions (#525).
