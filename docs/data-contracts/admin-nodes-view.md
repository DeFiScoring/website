# Read-only Blockchain nodes view (#244)

Files:
- `assets/js/admin-nodes-view.js`: pure renderers;
- `assets/js/admin-nodes.js`: the page script;
- `admin/nodes.html`: a standalone noindex page at `/admin/nodes/`.

Tests: `test/admin-nodes-view.mjs`.

## Inputs
- Session 13's #427 operator payloads (`test/sim/ops-payloads.mjs`), built from the real modules: fleet, node detail and score-to-source, in four incidents (steady, no_spare, outage, stale).
- The #357 audit route, `GET /api/admin/audit?target={id}&verify=1`, on node detail only. It is rendered by `renderAuditReceipts`.
- The #359 read routes, `GET /api/admin/nodes` and `GET /api/admin/nodes/{id}`. These are mapped by `fromEnrollmentList` and `fromEnrollmentDetail`. Health, connection and routing eligibility are not in those routes, so they render as "Unknown".

## Rules (asserted)
- **Read-only for every role.** No button, form, input, select, inline handler or `javascript:`. The page script issues GETs only: one node route, plus the audit route on node detail.
- **Actions.** Actions a role holds are listed as text, with their permission, on desktop node detail only. The auditor sees none and reads "you can inspect but not change", even where the base lacks #292 role filtering. The 390px view is read-only triage.
- **Separate dimensions.** Connection, chain verification, routing eligibility and scoring source are four separate cells.
- **Withheld and unknown.** A withheld input reads "Withheld", never 0. A node that never verified reads "Unknown: not verified yet".
- **Gates.** The gate depends on the HTTP status and a whitelisted `error` code only. Server `message`, `detail` and unknown codes are never echoed.
  - 401 reads "Session ended" (re-auth). It links to `/dashboard/` and says nothing about roles. A 401 from the audit route also replaces the page.
  - 403 with `step_up_required` or `step_up_expired` reads "Step-up expired". Read-only pages do not need step-up.
  - 403 with `identity_*` reads "Identity not verified".
  - Any other 403, and 404, reads "Not found", so a role denial reveals nothing.
  - Any other status reads "Service unavailable".
  - A 403 from the audit route alone keeps the node detail and adds a short note that the receipts need `audit.read`.
- **Audit receipts.** Each entry shows when, action, actor and role, outcome, reason and its chain position. An entry has a position (`#seq`) or reads "not recorded in the chain".
  - The banner shows the server's chain verification.
    - If the chain is verified, the banner says so and states that receipts are hash-chained, not signed.
    - If problems are found, they are counted by kind (`missing`, `edited`, `broken_link`, other), the receipts are marked unconfirmed, and the operator is asked to report it privately. Problem detail is not shown.
    - With no result, the banner reads "not verified".
  - Before and after snapshots are not shown.
- **Escaping.** All payload text is escaped, including attribute values and pill classes.
- **Redaction.** Fields named like secrets or URLs are dropped before rendering; `*_ref` fields are kept.
- **Empty states.** An empty owner-node list is worded as a healthy state.
- **History.** History rows (#359 `endpoint_transitions`) show the actor (including `system:guard`), state change, reason, evidence ref and an ISO time.

## Mutations (each makes the suite fail)

| Mutation | Failing checks |
|---|---|
| 401 rendered as Not found | 1 |
| No error-code whitelist | 1 |
| Step-up code honoured on any status | 1 |
| Unrecorded receipt left blank | 1 |
| Chain problems shown as verified | 2 |
| Server message echoed | 1 |
| Page does not pass the error body | 1 |

Redaction of receipts is defence in depth only. The renderer never prints secret-shaped fields, so removing `redact` there fails no check.

## Not in this slice
- Linking the page from the console tab bar (`admin/index.html`) and serving health data on a read route. Both are requested through #200 and the console owners.
- A signed receipt. #357 chains rows by hash, and signing needs a key decision that is not in this lane.
- Model promotion, the incident/rollback timeline (not designed yet) and any mutation.

## Run
```bash
node test/admin-nodes-view.mjs
```
