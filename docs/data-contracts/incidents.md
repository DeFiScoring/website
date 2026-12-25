# Reviewer incidents (#232)

Module: `worker/lib/incidents.js` (pure). Tests: `test/incidents.mjs`.
Contract version `1.0.0`.

Tables: migration 0073. Sources, routes and pages: the last three sections, off
by default. A report made from an incident is stored by #234; see "Reports".

## Grouping

`groupIncidents(events, { window_ms = 30 min })` takes events carrying the
#221 / #228 ids (`ast:<rule>:<type>:<at>`).

- Repeated ids count as one event.
- Events on one subject join the open group while each arrives within the
  window of the group's latest event.
- The incident id is `inc_` + `sha256(subject ‖ first event id)[0:24]`,
  deterministic.
- An incident made only of `coverage_lost` / `coverage_restored` events has
  `kind: "coverage"` and `rating_change_asserted: false`.
- Severity is the highest of its events.

## Attribution

`attribute(before, after, evaluate, { precision })` takes snapshots
`{ snapshot_id, model_version, rating, dimensions, lineage { inputs {key:
{value, status}} } }`. `evaluate(model_version, inputs)` re-runs the recorded
model and is supplied by the model registry (#176) or lineage (#175).

Sequential decomposition, stated in `method`:

| step | value | component |
|---|---|---|
| R0 | before rating (recorded) | |
| A | evaluate(after model, before inputs) | `model_delta = A − R0` |
| B | evaluate(after model, before values on the after coverage) | `coverage_delta = B − A` |
| R1 | after rating (recorded) | `input_delta = R1 − B` |

- The components are computed as integers at `precision` and sum **exactly**
  to `total_delta`. The same split is done per dimension.
- The order matters for interaction effects. That is why the method is
  named.
- **Never guesses.** Missing lineage on either side, lineage that does not
  reproduce the recorded rating, or a model that can't be re-run gives
  `status: "unavailable"` with a `reason` and every number `null`.
- A dimension missing from one side makes the attribution `partial`, and that
  dimension is marked unavailable.
- Only inputs with status `observed`, `observed_zero` or `partial` count as
  covered. `coverage_changes {lost[], gained[]}` names the inputs.

`evidenceDiff(before[], after[])` → `{ added, removed, aged_out, changed,
disagreeing }` (ids).

## Disposition state machine

`open → acknowledged → dispositioned → reopened → (acknowledged |
dispositioned)`.

`applyAction(incident, action, ctx)` with
`ctx { session, now, if_match, writeAudit }` checks, in order:

1. Session, failing closed: none → 401; revoked or expired →
   `401 session_invalid`; role not `reviewer` → 403. Errors carry no incident
   data.
2. Action type (400).
3. `if_match` against the version → `409 stale_version` with the current
   version.
4. Allowed transition → `409 invalid_transition`.
5. Validation: a disposition needs a `code` (422 `code_required`) and a
   non-blank `reason` (422 `reason_required`). A reopen needs a reason.
6. Audit entry `{incident_id, action, actor, role, at, before {status,
   version}, after {…}, reason, code, follow_up_at, links}` → `writeAudit`.
   If it throws, the result is `500 audit_write_failed` and no new state.
7. A new, frozen incident at `version + 1` with the entry appended to
   `history` (and to `dispositions` for a disposition).

History arrays and entries are frozen: an update, delete or in-place append
throws. The store must commit with a compare-and-set on
`audit.before.version`. That is how concurrent reviewers resolve to one
commit. The durable table should also refuse UPDATE and DELETE (triggers, as
in #236).

### Assignment and report attachment

Two more actions change an incident without moving its status. Both go
through the same session, version and audit steps above, so each is
compare-and-set, audited before it applies, and refused for ordinary,
revoked and expired sessions.

- **`assign`** `{ assignee: user_id | null, reason? }`, allowed while the
  incident is open, acknowledged or reopened (a dispositioned incident is
  reopened first). The entry adds `before.assignee` and `after.assignee`.
  `no_change` and a malformed id are 422. **Who may assign is an open owner
  decision** (#232/#225), so it is a policy parameter, `ctx.assign_policy`:

  | Policy | Rule |
  |---|---|
  | `self_only` (**default**, least privilege) | A reviewer assigns an unassigned incident to themselves and clears their own assignment. Naming anyone else is `403 assign_not_permitted`; touching another reviewer's incident is `409 assigned_to_other` with the holder. |
  | `any_reviewer` | A reviewer may assign, take over or clear. A named user other than the caller must pass the injected `ctx.isAssignable(user_id, incident)` (a reviewer whose scope covers the subject); without that check every such name is `422 assignee_not_eligible`. |

  An unknown policy fails closed (`500 assign_policy_invalid`).
- **`attach_report`** `{ report: { id, content_hash, incident_id } }`, allowed
  in every status. The report must name this incident in its own hashed
  inputs (`report_not_for_incident`, 422); the same report twice is
  `409 already_attached`. The incident gains
  `reports[] { report_id, content_hash, attached_at, attached_by }`; the entry
  adds `report_id` and `content_hash`. The API layer
  (`reviewer-api.js attachReport`) loads and re-hashes the stored report
  before calling this, so `applyAction` never sees an unverified hash.

The entries of `acknowledge`, `disposition` and `reopen` keep the shape
above; only `assign` and `attach_report` add fields.

Disposition codes (provisional; #225 owns the list): `market_movement`,
`model_revision`, `evidence_loss`, `data_error`, `false_positive`,
`unresolved`, `escalated`.

## Sources

`worker/lib/review-incident-scan.js`, once a day. Test: `test/review-incidents.mjs`.

| Event | When | Severity (provisional, #225 owns it) |
|---|---|---|
| `rating_changed` | Two published snapshots of a cohort rate the subject in different bands | `critical` for two or more bands worse, `warning` for one, `info` for better |
| `coverage_lost` | Rated before, not rated or not in the snapshot now | `warning` |
| `coverage_restored` | Rated again, in the band published last | `info`. Joins an incident that is still active. Opens none |
| `override_expired` | A recorded override ran out in the last seven days, unrevoked | `info` |

- A rating that comes back in **another** band is `rating_changed`, compared with
  the last published rating, so a move during a data gap is not lost.
- Only `rating_changed` makes an incident say that a rating changed. Other
  incidents carry no attribution.
- Attribution runs the recorded model on the recorded inputs of both snapshots.
  A rating is its severity on the model's 0 to 100 scale. If the evaluator, the
  lineage or the publication context is missing, the status is `unavailable`.
- An event says how its figure came to be current when that was not the next
  scheduled publication: `published_as: "restated"` with `revises` and
  `revision_reason`, or `published_as: "rolled_back"` when a snapshot that had
  been current before was put back. The page says so before the attribution,
  whose "input values" part would otherwise read as a movement.
- A change of band edges alone moves no severity, so its difference is 0.
- The event id comes from its cause, so running twice adds nothing.
- The first run for a cohort looks at its latest change only.
- A snapshot that fails its hashes raises nothing and fails the run.
- **Customers' alert rules and deliveries are not read.** They are private to
  the account, and what they fire on is these same published records.

## Routes

`worker/handlers/review-incidents.js`.

| Route | |
|---|---|
| `GET /api/v1/review/incidents` | Filters: `reviewer-api.md`, "List queries" |
| `POST /api/v1/review/incidents/acknowledge` | `{ targets: [{ id, if_match }] }`, at most 50. One result each |
| `GET /api/v1/review/incidents/{id}` | With events, evidence difference and history |
| `POST /api/v1/review/incidents/{id}/actions` | `acknowledge`, `disposition`, `reopen` or `assign`, with `If-Match` |
| `POST /api/v1/review/incidents/{id}/attribution/replay` | Recorded in the history |
| `GET /api/v1/review/incidents/{id}/reports` | `{ reports[], can_make }`. Each report is checked against its record on every read |
| `POST /api/v1/review/incidents/{id}/reports` | `{ request_key }`, with `If-Match`. Makes a report and attaches it |
| `GET /api/v1/review/history?ref=incident:{id}` | Entries and chain status |

**Who.** A reviewer is an account that may use `disposition.record`: today the
analyst role. A grant with a scope of `subject_id` or `subject_type` covers only
those subjects. An incident outside it reads the same as a missing one. The
permission is held by roles only, so while `AUTHZ_MODE` is `legacy` or `dual`
everyone gets 403.

**History** is the chain of migration 0053 under `incident:{id}`. A change and
its entry commit together. The entry has the real role in place of `reviewer`.

**Assignment** follows `self_only`. `assignee: "me"` is the caller.

**Pages:** `/admin/review-incidents/` (list) and `/research/review/incident/`.
Test: `test/review-incidents-a11y.cjs`.

## Reports

`worker/lib/incident-report.js`, schema `incident-report/1`. A report is a stored
`incident` record (`report-record.md`), kept in `report_records` (migration 0072).

- **It says how the incident stood at its own `created_at`:** the ratings before and
  after, attribution, evidence difference, events and decisions. It is read from the
  events, the history and the published snapshots, which cannot change. A later event
  or decision therefore leaves it as it was, and rebuilding gives the same bytes.
- **The link** is the `attach_report` entry in the incident's history. The report names
  the incident in its hashed inputs. There is no table for it.
- **It names no person.** Decisions have the role; the history has who.
- **Refused:** `reports_off`, `retention_not_set` (503), `no_snapshots` (422, for example
  an expired override), `input_missing` (409, a cited snapshot is gone or fails its
  hashes), `attribution_not_reproduced` (409, the model no longer gives what the page
  shows), `stale_version` (409).
- **Sent again** with the same `request_key`: the same report, attached if it was not yet.
- **Who:** the reviewer who made it can list, download, rebuild and delete it at
  `/api/v1/reports`, as long as they are a reviewer for that subject. After that it is
  a 404, and the account export lists it without its content. Other reviewers see that
  it exists. A report past its retention
  date is shown as `expired`, and as `deleted` once it is purged.

## To turn it on (owner)

Migrations 0053 and 0073 applied, `AUTHZ_MODE` set to `roles`, and
`REVIEW_INCIDENTS_ENABLED` set to `"true"`. The daily scan and the routes start
together. To stop, unset the variable. The records stay.

Reports also need migration 0072, `REPORT_RECORDS_ENABLED` and `REPORT_RETENTION_DAYS`.
