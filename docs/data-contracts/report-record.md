# Report records (#234)

Module: `worker/lib/report-record.js` (pure). Tests: `test/report-record.mjs`.
Record schema `report-record/1`.

**Status: record, hash, verification, rendering and regeneration logic.** The
renderers are `worker/lib/report-render.js` (tests: `test/report-render.mjs`,
see "Rendering"). Regeneration from stored inputs is
`worker/lib/report-regenerate.js` (tests: `test/report-regenerate.mjs`, see
"Regenerating from stored inputs"). The table and the `/api/v1/reports*` routes exist and are switched off (see
"Storage and routes"). The exports page, the source that supplies published
snapshots and the retention period (owner, #114) are still open.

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
| `lookthrough` | `lookthrough_id` (#230), `registry_version`, `price_snapshot_id`; `run_id` too when made from a stored run, and a record without it cannot be rebuilt |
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

## Storage and routes (`migrations/0072_report_records.sql`)

Handler: `worker/handlers/report-records.js`. Storage: `worker/lib/report-records-d1.js`.
Tests: `test/report-records-route.mjs`. Everything is off until three things exist:

| Needed | Set by | Until then |
|---|---|---|
| `REPORT_RECORDS_ENABLED` = `"true"` | owner, after migration 0072 | the dispatcher's `404`, and no table is read |
| `REPORT_RETENTION_DAYS`, a whole number from 1 to 9999 | owner (#114) | `503 retention_not_set`: nothing is saved |
| `PORTFOLIO_RISK_API_ENABLED` | owner | `503 source_unavailable` for `lookthrough` and `scenario_run`, which read the member's own stored runs |
| published ratings (migrations 0019 and 0021) | the publication job (#217) | `asset` and `comparison` answer `404 not_found`: there is no rating to report on |
| a source for `portfolio_exposure` (`opts.reportSources`) | engineering | `503 source_unavailable` |

| Route | Answer |
|---|---|
| `POST /api/v1/reports` `{request_key, type, subject {type, id}, as_of?, run_id?, accept_withheld?}` | `201 {id, content_hash, inputs, created_at, expires_at}`; a retry with the same key is `200` with the same report. The page names what to report on. Any figure it sends is refused (`400 unknown_field`). |
| `GET /api/v1/reports` | the caller's reports, newest first (see `reviewer-api.md`, "Export history") |
| `GET /api/v1/reports/{id}` | metadata and status, no figures |
| `GET /api/v1/reports/{id}/download?format=` | the file, rendered from the stored copy after it is checked against its hash |
| `POST /api/v1/reports/{id}/verify` `{format?, artifact?}` | rebuilds the report from its stored inputs: `{matches, stored_hash, regenerated_hash, stored_intact, differences[], formats}`. A downloaded copy can be sent back as `artifact`. |
| `DELETE /api/v1/reports/{id}` | removes the content; the id stays, so the owner sees `410 deleted` |
| `GET /api/v1/reports/verify?id=&hash=` | public: `{known, created_at}`. An unknown id and a wrong hash give the same answer. It is under the read limit of the other public v1 routes. |

- **Status is never guessed.** When no source can say whether the inputs are still
  current, the status is `unavailable`.
- **Another member's report** is the same `404` as one that does not exist.
- **Withheld subjects** need `accept_withheld: true`; the report then gives the reason.
- **Expiry** is fixed when the report is made. A report past its date is no longer
  read, listed or confirmed. `purgeReportRecords(env)`, the daily job `report-retention`, then removes the content; its
  cron line is requested on #200.
- **The database refuses** any edit of a stored report, and any edit or removal of
  its history while the report row exists. The history is one hash chain per report.
  Deletion and its history entry are one batch.
- **Limits** (engineering defaults, not plan allowances): 200 live reports per
  account, 512 KB per snapshot.
- **Account export** has `stored_reports`; account deletion removes both tables.

## Regenerating from stored inputs (`worker/lib/report-regenerate.js`)

`regenerateSnapshot(record, deps)` rebuilds the typed snapshot from the
record's stored `inputs` only, through the same producer that generated it.
Generation calls it too (with `{ type, inputs, created_at }`), so the stored
snapshot and every later regeneration come from one code path. Pure: every
lookup goes through `deps`, and no clock, fetch or storage is read.

| `deps` | what it returns |
|---|---|
| `loadSnapshot(id)` | the stored published snapshot with that id, or `null`. Asset: the research-source answer `{ asset, snapshot, superseded_by }`. Portfolio: `{ kind: "holdings", wallet, holdings }` or `{ kind: "module", key, result }` |
| `loadRun(run_id)` | the stored look-through run, or `{ scenario, lookthrough }` for a scenario run, or `null` |
| `loadRegister(version)` | the licence register stored under that `register_version`, or `null` |
| `exportBuilder` | research-export (`assets/js/research-export.js`), whose `build(answer, register)` makes the asset snapshot |
| `portfolioBuilder` | the #120 RWA report library (`assets/js/rwa-report-snapshot.js`), whose `buildSnapshot` makes the portfolio snapshot |

| `type` | producer | snapshot schema |
|---|---|---|
| `asset` | `build(loadSnapshot(snapshot_ids[0]), loadRegister(registry_version))`; exactly one snapshot id | `research-export/1` (research-export's object with `schema_version` added) |
| `portfolio_exposure` | `buildSnapshot({ wallet, generated_at: created_at, modules, holdings })` from the cited holdings and module snapshots | `rwa-report/1` |
| `incident` | `build(loadIncident(incident_id), { created_at })` in `worker/lib/incident-report.js`; the cited snapshots must still pass their hashes. Made at `POST /api/v1/review/incidents/{id}/reports` only (`incidents.md`, "Reports") | `incident-report/1` |
| `lookthrough` | `lookThrough()` over the positions and relationships the run stored; the id it gives must be the stored one | `lookthrough-report/1` |
| `scenario_run` | the stress-lab engine over that look-through, with the request read back from the run; every figure must equal the stored run | `scenario-report/1` |
| `comparison` | the public comparison (#219) of two to four assets, checked against the snapshots, model versions and time the record cites | `comparison-report/1` |
| `incident` | in review (#1600) | answers `unsupported_kind` |

### Reports on published ratings (`worker/lib/report-ratings-source.js`)

An `asset` report has subject `{type: "asset", id}`; a `comparison` has
`{type: "comparison", id}` with two to four different asset ids joined by `:`, kept in that order.
Both take `as_of`, a date, read as the start of that day. Test: `test/report-ratings.mjs`.

- **Same figures as the site.** Every figure comes from `GET /api/v1/assets/{id}/evidence` or
  `GET /api/v1/compare`, called in-process, with the same licence register. An input whose licence
  does not allow it is named and left out.
- **Rebuilt as of the moment it was made.** A comparison also stores `as_of` in its `inputs`. A
  revision or a withdrawal that came later changes the status, never the content. A report made
  under another version of the licence register answers `inputs_not_retained`; only the current
  version is kept.
- **Never a rating that was taken back.** When the newest rating by date is not the one in force
  (after a rollback), a new comparison answers `409 rating_not_in_force`, and an asset report
  `404`. A dated report under a model withdrawn since is made, and says `model_withdrawn`.
- **Consent for a withheld rating** is needed when any compared asset has one (`422 subject_withheld`).

| What happened after the report was made | Status |
|---|---|
| a correction of the snapshot (a revision) was published | `corrected`, with the replacement |
| the model behind the rating was withdrawn | `corrected`, without a replacement |
| a later snapshot of the same list rates the same asset again | `superseded`, with that snapshot |
| a later snapshot leaves the asset out | no change |

A scenario report is asked for with `run_id`; a look-through report takes the run that stood at
`as_of` (a date is the start of that day, as on the portfolio page), or the newest. A run that
used a concentration threshold which nothing crossed does not record that threshold, so it cannot
be rebuilt: the answer is `input_mismatch`, and no report is made. A run without a price snapshot
answers `inputs_incomplete`. Nothing records yet whether a price was corrected later, so the
status of both types is `unavailable`, never `current`.

Typed answers instead of a snapshot (`{ ok: false, error, … }`):
- `input_missing` with `input` (`snapshot_ids`, `model_versions` or
  `registry_version`) and the `id` or `version` that is gone. A pruned input
  is never replaced by current data.
- `input_mismatch`: the store answered with a different snapshot id, register
  version or model version than the record names. The answer is not used.
- `demo_not_recorded`: the stored snapshot is demo data, or a portfolio has
  no wallet (the producer would build the demo portfolio).
- `producer_missing`, `unsupported_kind`, `regeneration_failed` (the producer
  threw).

`regenerateAndVerify(record, deps, { artifacts, formats, status })`:
- recomputes the content hash of the record as rebuilt (same id, inputs and
  `created_at`; regenerated snapshot) and compares it with the stored hash.
  `content_hash { stored, recomputed, regenerated, stored_intact, matches }`
  uses `verifyStored`, and `snapshot { matches, differences[] }` uses
  `verifyRegeneration`;
- re-renders every format (`report-render/1`) from the rebuilt record and
  compares it byte for byte with the stored artifact in `artifacts[format]`,
  or with what the stored record renders to when no artifact is given.
  Per format: `matches`, `artifact_matches_record` (`verifyArtifact` against
  the stored record), both artifact hashes, `first_difference` and
  `differences[]` (identity block as `report/<key>`, values as JSON pointers,
  each with the stored and regenerated value; capped at 100);
- `matches` is true only when the snapshot and every checked format match.

This is the computation behind `POST /api/v1/reports/{id}/verify` →
`{ matches, regenerated_hash, differences[] }`. The route, the `reports`
table that holds the record and its artifacts, and the stores behind `deps`
are not part of this slice.

## Page

`/dashboard/exports/` (`assets/js/pro/exports-app.js`) uses only the routes above. It is not linked while `REPORT_RECORDS_ENABLED` is off, and says so when opened. It shows a changelog link only when the path stays on this site, and "Status not checked" when no source could answer. Test: `test/exports-page.cjs` (Chromium against the real dispatcher).
