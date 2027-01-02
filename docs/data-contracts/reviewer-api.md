# Reviewer persistence and API contract (#232, #234, #235)

Status: **fixture-only.** It consists of:
- a store contract and an in-memory store: `worker/lib/reviewer-store.js`;
- HTTP-shaped handlers: `worker/lib/reviewer-api.js`;
- tests: `test/reviewer-api.mjs`;
- UI payload examples: `test/fixtures/reviewer-api/payloads.golden.json`.

The review-queue part has routes since #235 (`review-queue.md`, "Routes").
Incidents have a D1 store and routes since #232 (`incidents.md`, "Routes").
Reports have no D1 adapter, migration or route here.

It builds on `report-record.js` (#335), `incidents.js` (#344) and
`review-queue.js` (#361). This branch carries all three by merge until they land.

## Store contract (`ReviewerStore`, v1.0.0)

| Method | Rule |
|---|---|
| `insertReport(record)` | Insert-only. The same id again is refused (`exists`). Content that does not hash to `content_hash` is refused (`content_hash_mismatch`). |
| `getReport(id)`, `lookupReportHash(id)` | Copies. The lookup returns only `{ content_hash, created_at }`. |
| `insertIncident`, `getIncident`, `casIncident(id, expected_version, next)` | CAS. `next` must keep the id and set version to `expected + 1`. |
| `insertItem`, `getItem`, `casItem` | The same as incidents. In addition, `insertItem` refuses an item whose `cause_key` matches an open or claimed item (`duplicate_cause`). A D1 adapter enforces this with a unique partial index on `cause_key` where the state is open or claimed. |
| `scanIncidents()`, `scanItems()` | Copies of every record, for the list queries. A D1 adapter may push the filters into SQL, provided its results are the same as `reviewer-list.js` gives on the full scan. |
| `append(entry)` | Synchronous, so it can be the `writeAudit` of `applyAction()` and `transition()`. Each stored entry is `{ seq, ref, prev_hash, entry, entry_hash }`. The store has **no update or delete**. |
| `history(ref)` | Entries for `incident:<id>`, `item:<id>` or `report:<id>`, in `seq` order. |
| `verifyChain()` | Recomputes every hash from genesis (`sha256:000…`). Returns `{ ok, length, head }` or `{ ok: false, broken_at }`. |

`checkReviewerStoreContract(makeStore, { validReport, tamperedReport })` runs
11 checks. A D1 adapter must pass them before it is wired.

## Handlers

Every handler returns `{ status, body }`.

- **Session first.** A missing, revoked or expired session gets `401` and no content.
- **No existence leak.** A record the caller may not see gets `404`, byte-identical to a missing one.
- **History before the answer.** Every change and every refusal is in history before the handler returns. If the append fails, the change is refused (`500`) and nothing is stored.
- **CAS.** If another writer committed between load and commit, the handler records a `not_applied` entry that references the orphaned audit entry, then answers `409 stale_version` with the current version.

| Handler | Who | Notes |
|---|---|---|
| `readReport` | owner (`requested_by`) or an in-scope reviewer | Re-hashes the stored copy on every read. A mismatch gives `500 integrity_check_failed` with no content, and is recorded. Returns `reportStatus()` (current, superseded, corrected or inputs not retained, with banner). Each read is recorded. |
| `verifyReportPublic` | anyone | `{ known, created_at }` only. A wrong hash and an unknown id answer identically. A malformed request gets `400`. |
| `regenerateReport` | in-scope reviewer | Calls the injected `regenerate(inputs, type)`, then `verifyRegeneration()` with JSON-pointer differences. Inputs not retained gives `409`. The outcome is recorded. |
| `incidentAction` | reviewer whose `scope` covers the incident subject | A reviewer with **no** scope is refused, not defaulted to all. A non-reviewer gets `404`. `applyAction()` errors pass through (`422 code_required`, `409 stale_version`, `409 invalid_transition`). |
| `replayAttribution` | in-scope reviewer | Re-runs `attribute()` on the stored before/after snapshots and compares the result with the stored attribution in canonical JSON. A model that no longer reproduces gives `matches: false` with the replay `unavailable`. With no snapshots, the status is `unavailable` and there are no numbers. |
| `itemAction` | per injected `authorize` | `transition()` refusals are already recorded by the queue module. |
| `readIncident` | in-scope reviewer | `GET /api/v1/review/incidents/{id}` → `{ incident }`, the stored incident with `assignee` (null when unassigned) and `reports` (empty when none). Anyone else gets the same `404` as a missing id. |
| `assignIncident` | reviewer whose scope covers the incident subject | `POST /api/v1/review/incidents/{id}/assign` `{ assignee \| null, reason? }` with `If-Match`. Goes through `incidentAction`, so it has the same scope check, CAS, `not_applied` on a lost race, and history entry. `assign_policy` (default `self_only`) and `isAssignable` are parameters: who may assign others is an **owner decision** (see `incidents.md`, "Assignment"). |
| `attachReport` | in-scope reviewer who may also read the report | `POST /api/v1/review/incidents/{id}/reports` `{ report_id }` with `If-Match`. The stored report is re-hashed first (`500 integrity_check_failed`, never attached). A missing, deleted or unreadable report is `404 report_not_found`. The report must be an `incident` report whose hashed `inputs.incident_id` is this incident. Both directions are recorded: `incident.reports[]` (id and content hash) and an `attach_to_incident` entry in the report's history (followed by `not_applied` if the incident change is then refused). |
| `incidentReports` | in-scope reviewer | `GET /api/v1/review/incidents/{id}/reports`. Each attachment is re-checked on every read: `verified`, `hash_mismatch` (the stored report or its hash changed), `expired` (past its retention date, not purged yet), `deleted` (owner deletion, #234 tombstone) or `missing`. No report content. |
| `recordHistory` | reviewer | Entries plus chain status. |
| `listIncidentQueue` | reviewer | See "List queries". Non-reviewers get `403` with no rows. |
| `bulkAcknowledge` | reviewer | `{ targets: [{ id, if_match }] }`, at most 50. Each target goes through `incidentAction` on its own: its own scope check, version check and history entry. **Not all-or-nothing.** The answer is `200` when every target was applied, otherwise `207` with `{ applied, refused, results: [{ id, status, error? }] }`. Duplicate ids give `400` before anything is applied. |
| `listReviewItems` | any role that `authorize` lets act on at least one item type | See "List queries". Items the role cannot act on are still listed, with `permissions.reason`. |
| `submitItem` | internal producers (not a session route) | The one producer contract (#235). A cause with an open or claimed item returns that item (`200`, `created: false`). A new item is `201`. The `create` entry is appended **before** the insert. A producer that loses the insert race gets the winner's item, and its own entry is followed by `not_applied`. |

**Scope** is `session.scope = { all: true } | { subjects: [subject_id…] }`. It is
provisional until the #239 roles work (PR #292, session 08) settles the shape. At
that point `inScope` becomes a call to its `authorize()`.

## List queries (`worker/lib/reviewer-list.js`, v1.0.0)

Parameters arrive as `URLSearchParams`. An unknown or repeated parameter, or a bad value, gives `400 { error, field }`: `unknown_parameter`, `repeated_parameter` or `invalid_parameter`. A misspelt filter therefore never returns the whole queue. `limit` must be 1 to 100 (default 50). Lists are comma-separated.

**Incident queue** (`GET /api/v1/review/incidents`, #232):

| Parameter | Values |
|---|---|
| `status` | `open`, `acknowledged`, `dispositioned`, `reopened` |
| `severity` | `info`, `warning`, `critical` |
| `subject_type` | `asset`, `deployment`, `collection`, `entity`, `protocol`, `other` (from the subject id prefix) |
| `class` | the incident's `class` field |
| `attribution` | `complete`, `partial`, `unavailable`, `none` (no attribution stored) |
| `assignee` | a user id, or `none` for unassigned |
| `min_age_ms` | incidents opened at least this long ago |
| `sort` | `-opened_at` (default), `opened_at`, `-last_event_at`, `-severity` |

- Only incidents inside the session's scope are listed or counted in `matched`.
- A row is a summary: id, status, severity, subject `{ type, id }`, class, kind, times, `age_ms`, `event_count`, attribution status, assignee and version. Events, snapshots, history and disposition text come only from the detail read.
- **Assignment** is set by `assignIncident` (above). The default policy, `self_only`, lets a reviewer take an unassigned incident and hand it back; assigning someone else needs the owner to choose `any_reviewer` (#232/#225). When the assignee may no longer act on the incident (suspended, deleted, or without the role for that subject), another reviewer can clear the assignment or take it; the entry has `takeover: "holder_without_access"`.

**Review queue** (`GET /api/v1/review/items`, #235):

| Parameter | Values |
|---|---|
| `type` | the seven item types |
| `state` | `open`, `claimed`, `resolved`, `dismissed`. The default is `open,claimed`. |
| `subject_id` | one subject |
| `holder` | `me`, `none` or a user id |
| `overdue` | `true` or `false` |
| `sort` | `age` (default, oldest first) or `due` (earliest due first; no due date sorts last) |

Each item row carries `permissions` from `review-queue.js itemPermissions()`:
the role-level booleans and `reason`, plus `actionable` and per-action
`actions { allowed, reason, holder? }` for the caller (claimed by another
reviewer, final state, role not permitted, and so on). When the route injects
`registry` and `evidenceLookup`, rows also carry `subject` (merged, retired or
unknown) and `linked_evidence` (current, superseded or missing).

**Cursor.** The cursor is opaque base64url of `[sort, key, id]`, and the order is the sort key, then id ascending. Paging is keyset, so a record that arrives between pages does not shift the next page. A cursor reused with a different sort gives `400 cursor_sort_mismatch`. A cursor does not carry filters: a client that changes filters starts again from page one.

Examples are in `test/fixtures/reviewer-api/list-payloads.golden.json`. They are kept apart from `payloads.golden.json`, which `test/reviewer-incident.mjs` pins byte for byte.

## UI payload examples (for session 06)

`test/fixtures/reviewer-api/payloads.golden.json` holds real handler outputs.
The test regenerates it and compares it byte for byte. Its keys:

| Key | View state |
|---|---|
| `report_read_owner` | report page: verified, current |
| `report_read_corrected` | report page: correction banner |
| `report_read_not_permitted` | not found (also shown for "not yours") |
| `report_integrity_failure` | integrity error, no content |
| `public_verify_known` / `public_verify_unknown` | public verify page |
| `regenerate_drift` | reviewer regenerate: differences list |
| `incident_dispositioned` | incident after disposition |
| `incident_out_of_scope` | action refused, out of scope |
| `incident_history` | append-only timeline with refusals and chain status |
| `attribution_replay` | model / coverage / input decomposition, replay matches |
| `item_resolved` | review item resolved with its link |

To regenerate deliberately:

```
UPDATE_GOLDEN=1 node test/reviewer-api.mjs
```

## Export history and deletion (`worker/lib/report-history.js`, #234)

| Handler | Who | Notes |
|---|---|---|
| `listReports` | the owner | `GET /api/v1/reports?type=&subject=&incident=&status=&limit=&cursor=`. Lists only the caller's own, undeleted records, newest first, with the id breaking ties. The default `limit` is 25 and the maximum 100. `status` filters on `reportStatus()`: `current`, `superseded`, `corrected` or `inputs_not_retained`. Rows are metadata plus status and banner; content comes from `readReport`, which re-hashes the stored copy. Unknown, repeated or bad parameters are `400 { error, field }`. |
| `deleteReport` | the owner | `DELETE /api/v1/reports/{id}`. Anyone else, a reviewer included, gets `404`, the same as for a missing id. The `delete` history entry is appended first; if that fails, nothing is deleted (`500`). A second delete is `410 deleted` with the first deletion time. |

**What deletion removes.** The store replaces the record with a tombstone: `{ id, record_schema, type, requested_by, created_at, deleted_at }`. The snapshot, inputs, subject and content hash are gone.
- The id stays taken, so it is never reused.
- After deletion:
  - `readReport` returns `410 deleted` to the owner and `404` to everyone else;
  - `regenerateReport` returns `404` without running;
  - the public verification answers `known: false`.
- The `delete` history entry records the report id and the actor, not the hash or subject. Earlier history entries, such as reads and regenerations, stay, because the log is append-only. They contain no report content.

**Open for #114 and the owner:**
- the retention period;
- whether a deleted report's hash should stay publicly verifiable;
- whether a report attached to an incident (#232) may be deleted by the reviewer who generated it. Today it can. The incident keeps the id, and `incidentReports` shows that attachment as `deleted`, so the gap is visible rather than a silent dangling id.

## Proposed tables (not a migration; slot to be requested on #200 when a D1 adapter is written)

- `report_records` (insert-only, except that a user deletion replaces the row with the tombstone above; the `deleted_at` column from #234's proposed `reports` table)
- `incidents` (version CAS)
- `review_items` (version CAS)
- `reviewer_history`: `seq` PK, `ref`, `prev_hash`, `entry_json`, `entry_hash`, with triggers that refuse UPDATE and DELETE, as #196 does for evidence.

#236 durable admin audit (PR #357, session 08) may be the right home for
`reviewer_history`. Session 08 should say whether to reuse it before a slot is
asked for.
