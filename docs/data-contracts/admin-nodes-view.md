# Read-only Blockchain nodes view (#244)

Files:
- `assets/js/admin-nodes-view.js`: pure renderers;
- `assets/js/admin-nodes.js`: the page script;
- `admin/nodes.html`: a standalone noindex page at `/admin/nodes/`.

Tests: `test/admin-nodes-view.mjs`.

## Inputs
- Session 13's #427 operator payloads (`test/sim/ops-payloads.mjs`), built from the real modules: fleet, node detail and score-to-source, in four incidents (steady, no_spare, outage, stale).
- The #359 read routes, `GET /api/admin/nodes` and `GET /api/admin/nodes/{id}`. These are mapped by `fromEnrollmentList` and `fromEnrollmentDetail`. Health, connection and routing eligibility are not in those routes, so they render as "Unknown".

## Rules (asserted)
- **Read-only for every role.** No button, form, input, select, inline handler or `javascript:`. The page script issues one GET and nothing else.
- **Actions.** Actions a role holds are listed as text, with their permission, on desktop node detail only. The auditor sees none and reads "you can inspect but not change", even where the base lacks #292 role filtering. The 390px view is read-only triage.
- **Separate dimensions.** Connection, chain verification, routing eligibility and scoring source are four separate cells.
- **Withheld and unknown.** A withheld input reads "Withheld", never 0. A node that never verified reads "Unknown: not verified yet".
- **Gates.** 401, 403 and 404 all read "Not found", never a sign-in prompt. "Identity not verified", "Step-up expired" and "Service unavailable" each have their own wording.
- **Escaping.** All payload text is escaped, including attribute values and pill classes.
- **Redaction.** Fields named like secrets or URLs are dropped before rendering; `*_ref` fields are kept.
- **Empty states.** An empty owner-node list is worded as a healthy state.
- **History.** History rows (#359 `endpoint_transitions`) show the actor (including `system:guard`), state change, reason, evidence ref and an ISO time.

## Not in this slice
- Linking the page from the console tab bar (`admin/index.html`) and serving health data on a read route. Both are requested through #200 and the console owners.
- Model promotion, the incident/rollback timeline (not designed yet) and any mutation.

## Run
```bash
node test/admin-nodes-view.mjs
```
