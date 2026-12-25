# Evidence items, stance and source documentation (#184, evidence half)

Version: `1` (`EVIDENCE_ITEMS_VERSION` in `worker/lib/evidence.js`). The evidence taxonomy in [evidence-types.md](evidence-types.md) is unchanged and keeps its own version.

Tests: `test/evidence.mjs`. Storage: `migrations/0049_evidence_items.sql`.

## What this adds, and what it does not

- **Adds:** evidence items with a stance, the counterevidence rule, public redaction, documentation fields for sources, and a foreign-key check from stored observations to that documentation.
- **No new route.** The payload is for `GET /api/v1/assets/{id}/evidence`, which #222 creates. #184 extends that route's contract. `GET /api/v1/sources` is the public view of the one source registry. #222's route is now declared (`worker/handlers/v1/evidence.js`) and serves this payload as `data.evidence_items`, points in time at the snapshot's as-of, with the override markers. `GET /api/v1/sources` still waits for S03.
- **No second source registry.** The "source registry" overlap on #200 is still open. The documentation fields below are added to whichever table S03 rules is the registry. Until then, the functions take documentation entries as input.
- **No copied bytes.** An item points at the immutable evidence store (`evidence_objects.ref`, #196) and never copies its bytes.

## Evidence item

```
{ item_id, subject_type, subject_id, dimension, evidence_type, document_kind, source_id,
  stance, material?, contradicts_item_id?, published_at, retrieved_at, content_hash,
  storage_ref, reviewer_role, summary?, doc_url?, supersedes_id?, recorded_at }
```

- **`stance`:** `supports`, `contradicts` or `context`. The payload also carries `role`, using the word the browser export already reads (`assets/js/research-export.js`): `supporting`, `counterevidence` or `context`.
- **`evidence_type`:** one of the taxonomy types. **`document_kind`:** `attestation`, `audit`, `filing`, `incident_report`, `dossier`, `catalog_entry` or `observation`.
- **`storage_ref`:** must equal `sha256:<content_hash>`, and that object must be `stored` when the item is recorded.
- **`reviewer_role`:** a role id (`[a-z][a-z0-9_]*`). It is never a person's name.
- **`material`:** required on a contradicting item, and only on one. **`contradicts_item_id`:** optional, and it must name an item of the same subject and dimension.
- **`item_id`:** derived from the identifying fields, so the same submission cannot be stored twice.
- **Append-only:** items and review decisions are never updated or deleted (schema triggers).

## States

| State | How it is set |
| --- | --- |
| `submitted` | Stored, with no review decision yet. Not public. |
| `accepted` / `rejected` | The latest `accepted` or `rejected` review row. Rejected items are not public. |
| `superseded` | Derived: a later accepted item names this one in `supersedes_id`. |
| `link_broken` | Derived on read: the object is missing or expired, its ref differs from the item's hash, or the evidence store's verify-on-read returns `tampered` (`hash_mismatch`). The item stays on record, marked. |

A contradicting item is **resolved** when two distinct reviewer roles have recorded a `resolved` review row. This is the RWA rule in `class-rwa.js`.

## Counterevidence rule (published)

This rule applies per dimension, for every class:

1. Only items in the `accepted` state count. Superseded and link-broken items do not.
2. If any contradicting item is unresolved and material, the dimension is `conflicting`, with reason code `sources_in_conflict`. For a required dimension that is an abstention ([bands-and-abstention.md](../models/bands-and-abstention.md)).
3. Otherwise, if there is any contradicting item (resolved, or not material), confidence for that dimension drops by **one level**. It drops once, however many such items there are.
4. If there is no contradicting item, there is no effect.

The rule changes confidence levels only. It never changes a severity value. This module states it and computes it.

**Where it is applied.** `runPublicationJob` applies step 2 for every class (`contradictionsAsOf`, `applyContradictions`). It reads the items recorded and the reviews made by the as-of, so a later review never changes an earlier cut-off. A time that cannot be read is refused when the item or review is stored, and stops the publication if one is found (`evidence_time_unreadable`). The published item carries `counterevidence: [{ dimension, reason_code, item_ids }]`, and reconstruction and the reviewer export re-apply it. The stored evaluation keeps what the model gave, because it depends on the version and its features alone. Step 3 is shown on the evidence read and is not yet applied to a published confidence: published items carry no confidence level. Shadow runs do not read evidence items.

## Public payload: `GET /api/v1/assets/{id}/evidence`

`assetEvidencePayload({ subject_type, subject_id, items, register, as_of })` returns:

```
{ evidence_items_version, subject, as_of,
  evidence: [{ id, subject, dimension, stance, role, material, contradicts, resolved, type, document_kind,
               source, observed_at, ingested_at, content_hash, storage_ref, reviewer_role,
               status, reason, doc_url, summary | (summary: null, withheld_under_licence: true, licence) }],
  counts: { supports, contradicts, context },
  counterevidence: { <dimension>: { effect, reason_code, confidence_levels_lowered, contradicting_ids } },
  licence_register }
```

- **One response:** supporting and contradicting items come back together, each with its stance.
- **Redaction:** this uses the same rule as the export. Only a licence-register entry with `redistribution: "allowed"` may show its summary. Any other source has its summary removed and its licence named. A source missing from the register is not cleared.
- **What is never in the payload:** the R2 storage key and any personal name.
- **Export compatibility:** a test feeds the payload's `evidence` array to `research-export.js` `build()` unchanged. Roles and the licence marker survive.

## Source documentation

Documentation fields (`SOURCE_DOC_FIELDS`): `source_id`, `observes`, `source_class`, `method_summary`, `cadence`, `limitations` (at least one), `licence_id` and `hierarchy` (`[{ class_label, position }]`, #186).

- **`source_class`:** one of the class gate's `SOURCE_CLASSES`. The test keeps the two lists equal.
- **Foreign-key check:** `undocumentedSources(db, docs)` lists every `source_id` that appears in `observations`, `evidence_objects` or `evidence_items` and has no documentation entry, with the tables where it was seen.
- **`GET /api/v1/sources`:** `sourcesPayload(docs, register)` lists each source with its licence name and redistribution status. An incomplete entry is listed as `incomplete` with its problems, never dropped.

## Open, and owned elsewhere

- **S03:** the source-registry ruling, the routes, and the contract-index rows.
- **S06 / S11:** the page consumer (`research-export.js`). The payload already matches its `role` field.
- **S09:** class implementations applying the counterevidence effect.
- **The first #184 bullet** (the RWA manifest imported as `curated_research` items) runs once the tables exist.

## Changelog

- **1** (2026-12-14): First version: items, stance, derived states, the counterevidence rule, redaction, source documentation fields and the FK check.
