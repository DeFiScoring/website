# Report records (#234)

Module: `worker/lib/report-record.js` (pure). Tests: `test/report-record.mjs`.
Record schema `report-record/1`.

**Status: record, hash and verification logic only.** The `reports` table, the
`/api/v1/reports*` handlers, `report-render.js`, the exports page, and
retention and storage (#114) are not part of this slice.

## What a record is

A record wraps a typed snapshot that already exists. It adds identity, the
identifiers needed to regenerate the snapshot, and a hash. For RWA reports the
snapshot is #120's `rwa-report/1` (`assets/js/rwa-report-snapshot.js`, PR
#272), used **unchanged**. The record never edits or re-derives snapshot
values, and `snapshot_schema` stores the snapshot's own `schema_version`.

```
{ id, record_schema, type, subject {type, id}, requested_by, created_at,
  inputs {…per type…}, snapshot_schema, snapshot, content_hash }
```

| `type` | required `inputs` |
|---|---|
| `asset`, `comparison`, `portfolio_exposure` | `snapshot_ids`, `model_versions`, `registry_version` |
| `lookthrough` | `lookthrough_id` (#230), `registry_version`, `price_snapshot_id` |
| `scenario_run` | `run_id` (#231), `template_id`, `template_version`, `parameters`, `snapshot_ids`, `registry_version` |
| `incident` | `incident_id`, `snapshot_ids`, `model_versions` |

Missing inputs return `422 inputs_incomplete` with the list. Unknown inputs
return `400`. `snapshot_ids` are de-duplicated and sorted.

## Hash

`content_hash = "sha256:" + hex(sha256(canonicalJson({record_schema, type,
subject, created_at, inputs, snapshot_schema, snapshot})))`.

- Canonical JSON: keys sorted, no whitespace, numbers as `JSON.stringify`
  writes them. NaN, ±Infinity, `undefined` in arrays, BigInt and functions are
  refused, never written as `null`.
- The id, requester and storage metadata are **not** hashed. The same content
  gives the same hash whoever generated it, and the hash says nothing about
  who asked.
- The stored snapshot is the canonical copy, so later changes to the caller's
  object cannot alter it.
- A regenerated snapshot must reuse the stored `created_at` as its
  `generated_at`. That is what makes it byte-identical.

## Ids

`rpt_` followed by 26 Crockford base32 characters encoding 128 random bits
(randomness injected for tests). Ids are not derived from content or sequence,
so one id says nothing about another.

## Verification

- `verifyStored(record)`: the stored content still hashes to `content_hash`.
- `verifyRegeneration(record, regenerated)` returns `{ matches,
  regenerated_hash, differences[] {path (JSON pointer), stored, regenerated},
  truncated }`. Differences are capped at 100. A stored copy that fails its own
  hash is always reported as a mismatch.
- `publicVerify(lookup, id, hash)` needs both values, well-formed, and returns
  only `{ known, created_at }`. An unknown id and a wrong hash give the same
  answer. The hash comparison is constant-time. Rate limiting belongs to the
  route.
- `missingStoredInputs(record)` lists the required inputs a stored record
  lacks. Regeneration (`regenerateReport`, reviewer only) refuses such a record
  with `409 inputs_incomplete` and `missing[]`, before rendering. A renderer
  that throws or returns nothing gives `422 regeneration_failed`. Both are
  recorded in the history. Sessions and scope are checked first: anyone else
  gets the usual 401 or 404 and learns nothing about the record's inputs.

## Status

`reportStatus(record, { retained(snapshot_id), changes[] })` returns `current`,
`superseded`, `corrected` (a correction outranks a supersession; only changes
after `created_at` to the record's own snapshots count) or
`inputs_not_retained` (`can_regenerate: false`, with the reason; the stored
copy can still be downloaded). Retention covers every stored snapshot
identifier, including a lookthrough's `price_snapshot_id`. The banner carries
the kind, time and changelog link, plus `challenged_snapshot_id` (the input
version that changed), and from the change entry, `replacement_snapshot_id`,
`case_id` and `decision_ref` (null when the change entry has none). Stored
values never change.

## Demo

A snapshot with `status: "demo"`, `subject.kind: "demo"` or a watermark is
refused with `422 demo_not_recorded`. Demo exports are never recorded.
