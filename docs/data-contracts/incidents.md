# Reviewer incidents (#232)

Module: `worker/lib/incidents.js` (pure). Tests: `test/incidents.mjs`.
Contract version `1.0.0`.

**Status: state and attribution logic only.** The `incidents`,
`incident_events` and `incident_dispositions` tables, the `/api/v1/review/*`
handlers, console UI, report attachment (#234, PR #335) and the authorization
model (#117 / #239) are not part of this slice.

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

Disposition codes (provisional; #225 owns the list): `market_movement`,
`model_revision`, `evidence_loss`, `data_error`, `false_positive`,
`unresolved`, `escalated`.
