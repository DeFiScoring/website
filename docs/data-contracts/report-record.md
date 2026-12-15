# Report records (#234)

Module: `worker/lib/report-record.js` (pure). Tests: `test/report-record.mjs`.
Record schema `report-record/1`.

**Status: record, hash, verification and rendering logic.** The renderers
are `worker/lib/report-render.js` (tests: `test/report-render.mjs`, see
"Rendering"). The `reports` table, the `/api/v1/reports*` routes, the
exports page, and retention and storage (#114) are not part of this slice.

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

## Status

`reportStatus(record, { retained(snapshot_id), changes[] })` returns `current`,
`superseded`, `corrected` (a correction outranks a supersession; only changes
after `created_at` to the record's own snapshots count) or
`inputs_not_retained` (`can_regenerate: false`, with the reason; the stored
copy can still be downloaded). The banner carries the kind, time and
changelog link. Stored values never change.

## Demo

A snapshot with `status: "demo"`, `subject.kind: "demo"` or a watermark is
refused with `422 demo_not_recorded`. Demo exports are never recorded.

## Rendering (`worker/lib/report-render.js`, `report-render/1`)

`renderReport(record, format, { status })` renders `json`, `csv`, `html` or
`pdf` from the **stored record only**. It returns `{ body, media_type,
filename, artifact_hash, content_hash }`, where `artifact_hash` is the
sha256 of the bytes.

- **One basis.** A record whose stored content no longer hashes to its
  `content_hash` is refused (`500 integrity_check_failed`); a tombstone is
  `410`; a demo snapshot is `422 demo_not_rendered`.
- **One identity block** in every format: `report_id`, `content_hash`,
  `record_schema`, `render_version`, `type`, subject, `created_at` (the
  as-of), `snapshot_schema`, `model_versions` (or `template@version` for a
  scenario run), `citations` (`snapshot_ids`, `lookthrough_id`,
  `price_snapshot_id`, `run_id`, `incident_id` as present), `inputs`,
  `status` and `banner`.
- **One field table** in every format: each snapshot leaf as a JSON pointer
  and its canonical JSON value. Nothing is formatted, rounded or filled: an
  unpriced, unknown or withheld value stays `null` with its status, and an
  observed zero stays `"0"`.
- **Cover section.** `status` from `reportStatus()` is rendered in every
  format; superseded or corrected adds a notice with the date and changelog
  link (a visible note in HTML). It is not part of the content hash, so the
  values never change; an artifact is verified with the status it was made
  with.
- **PDF** is written directly (PDF 1.4, Courier, no creation date, ASCII
  only; non-ASCII text is `\u` escaped inside the JSON values), so it is as
  deterministic as the text formats, and its text layer is read back for the
  comparison. Long lines wrap with a `> ` continuation marker.

Checks:
- `verifyArtifact(record, format, body, { status })` regenerates the format
  and compares bytes, naming the first differing line.
- `parseRendered(format, body)` reads the identity block and field table back
  out of any format, and `formatParity(record)` requires all four to agree
  with the record, value for value.
