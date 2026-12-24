# Read-only incident and rollback history (#244 section 3)

Version 1.0.0. History: 1.0.0 (2026-12-15) first version, read-only.

One history over stored rows, grouped into incidents. Nothing is kept between requests and nothing is written. The console stays read-only (owner decision on #244).

Files:
- `worker/handlers/admin/incidents-read.js`: `handleAdminIncidentsRead(request, env)`, `incidentsReadModel(db, { window_ms })`.
- `assets/js/admin-incidents-view.js`: pure renderers, `renderIncidents(body, { httpStatus })`.

Tests: `test/admin-incidents-view.mjs`.

## Request
`GET /api/admin/incidents` (route requested from S03 through #200; not wired yet). Non-GET is 405 with `Allow: GET` before anything is read. 401 without a session; 403 without `audit.read` (held by `owner`, `infra_operator`, `auditor`). A failed read is 503 `{ success: false, error: "unavailable" }` with no server text.

## Sources
| Table | Event types |
|---|---|
| `admin_audit_log` | `audit.<action>`; actor id and role, reason, outcome. The actor wallet is not returned. |
| `endpoint_transitions` | `endpoint.<kind>` (register … quarantine, guard_quarantine, roll_back, retire) |
| `model_transitions` | `model.active`, `model.retired`, `model.rolled_back` |
| `model_promotions`, `model_rollbacks`, `model_guardrail_events` | `model.promotion`, `model.rollback`, `model.guardrail_halt` |
| `rank_snapshots` (rows with `supersedes`) | `snapshot.restated` |

Release records (#107) have no store. `sources.missing` names them and each incident's `release_record` is `null`.

## Grouping
Each event has a scope: `chain:<id>` for node events and the audit rows that record them, `model:<family>/<class>`, `cohort:<id>`, otherwise `audit:<target_type>:<target_id>`. `groupIncidents()` (`worker/lib/incidents.js`) groups events of one scope that follow each other within `GROUP_WINDOW_MS` (24 h). That window is a display grouping, not a policy value.

A group is an incident when it holds a trigger: `endpoint.quarantine`, `endpoint.guard_quarantine`, `endpoint.verification_failed`, `endpoint.roll_back`, `model.rolled_back`, `model.guardrail_halt` or `snapshot.restated`. It is `closed` at the first restoring event (`endpoint.roll_back`, `model.rollback`, `snapshot.restated`) at or after the trigger, and `open` otherwise.

## Response (200)
```
{ success: true, contract_version: "1.0.0", read_only: true, status: "populated" | "empty",
  sources: { read: [...], missing: ["release_records (#107)"] }, group_window_ms,
  incidents: [{ id, scope, opened_at, closed_at|null, status, trigger, rollback_target|null,
                note_ref: null, record: "complete"|"incomplete", missing: [...], release_record: null, event_ids }],
  timeline: [{ id, source, type, scope, at_iso, actor_id, actor_role, reason, target, detail, incident_id|null, missing: [...] }] }
```
`rollback_target` is `{ kind: "model_version", id }`, `{ kind: "snapshot", id, supersedes }` or `{ kind: "endpoint_allocation", id, to_bps }`.

## Incomplete records
A row that refers to a row which is not there marks its event and incident incomplete and names the missing row. It is never hidden:
- a human endpoint transition (actor not `system:*`) with no `node.transition` audit row for the same endpoint and kind within 60 s;
- a `node.transition` audit row whose endpoint, or matching transition, is missing;
- a `model.rolled_back` transition (other than a guardrail halt) with no `model_rollbacks` row;
- a rollback whose restored version is missing.

## Rendering rules (asserted)
- Events render in the body's order, which is stored time order.
- An open incident reads "Open" with no closed time. A post-incident note and a release record read "Not recorded".
- An incomplete incident reads "Record incomplete" and lists each missing row.
- No control, form or inline handler; tables have column headers; all text is escaped; gates echo no server text.

The test copies only the stored rows into a fresh database, in shuffled order, and gets an identical history.

## Run
```bash
node test/admin-incidents-view.mjs
```

## Route, switch and page

`GET /api/admin/incidents` is dispatched by `worker/handlers/admin/console-read.js`
together with `/api/admin/nodes`, `/api/admin/nodes/{id}`, `/api/admin/models`
and `/api/admin/universe`. All five are unknown paths until
`ADMIN_CONSOLE_READS_ENABLED` is `"true"` (owner). Each checks its own read
permission. `model.read` and `universe.read` are held by roles only, so those two
also need `AUTHZ_MODE` to be `roles`. No node action has a route: the console is
read-only.

Pages: `/admin/incidents/`, `/admin/models/`, `/admin/universe/`, `/admin/nodes/`.

The history reads the newest 2,000 audit rows. If there are more,
`sources.audit_rows_from` is the time of the oldest row read, and the page says so.
A step older than that is not reported as lacking its audit row.

Tests: `test/admin-console-read.mjs`, `test/admin-console-read-a11y.cjs`.
