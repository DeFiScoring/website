# Read-only Blockchain nodes view (#244)

Files:
- `assets/js/admin-nodes-view.js`: pure renderers;
- `assets/js/admin-nodes.js`: the page script;
- `admin/nodes.html`: a standalone noindex page at `/admin/nodes/`.

Tests: `test/admin-nodes-view.mjs`.

## Inputs
- Session 13's #427 operator payloads (`test/sim/ops-payloads.mjs`), built from the real modules: fleet, node detail and score-to-source, in four incidents (steady, no_spare, outage, stale).
- The #357 audit route, `GET /api/admin/audit?target={id}&verify=1`, on node detail only. It is rendered by `renderAuditReceipts`.
- The #359 read routes, `GET /api/admin/nodes` and `GET /api/admin/nodes/{id}`. These are mapped by `fromEnrollmentList` and `fromEnrollmentDetail`. Connection and routing eligibility are not in those routes, so they render as "Unknown" unless stored health says otherwise.
- The `health` part of the same two answers ([`endpoint-health.md`](endpoint-health.md)), merged by `withStoredHealth`.

## Rules (asserted)
- **Read-only for every role.** No button, form, input, select, inline handler or `javascript:`. The page script issues GETs only: one node route, plus the audit route on node detail.
- **Actions.** Actions a role holds are listed as text, with their permission, on desktop node detail only. The auditor sees none and reads "you can inspect but not change", even where the base lacks #292 role filtering. The 390px view is read-only triage.
- **Separate dimensions.** Connection, chain verification, routing eligibility and scoring source are four separate cells.
- **Withheld and unknown.** A withheld input reads "Withheld", never 0. A node that never verified reads "Unknown: not verified yet".
- **Gates.** The gate depends on the HTTP status and a whitelisted `error` code only. Server `message`, `detail` and unknown codes are never echoed.
  - 401 reads "Sign in required" (re-auth), for a first visit and for an ended session. It links to sign-in with this page as the way back (`/account/?next=…`) and says nothing about roles. A 401 from the audit route also replaces the page.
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
- **List order.** One line counts the endpoints by enrollment state. Quarantined and failed endpoints come first, then unknown states, then those on their way (verifying, canary, shadow), then serving, registered and retired. Enrollment and health directly follow the endpoint, so they are in view at 390px. The colour of an enrollment mark always comes with its word. Without enrollment states in the input, nothing is counted, sorted or claimed.
- **Escaping.** All payload text is escaped, including attribute values and pill classes.
- **Redaction.** Fields named like secrets or URLs are dropped before rendering; `*_ref` fields are kept.
- **Empty states.** An empty owner-node list is worded as a healthy state.
- **History.** History rows (#359 `endpoint_transitions`) show the actor (including `system:guard`), state change, reason, evidence ref and an ISO time.

## Stored health (#209)
- The fleet page has a second table, "Health measurements", with one row per endpoint. Node detail shows the same facts as a list. Both show the last verified block (number, hash, time), head and finalized lag, reorg depth, p95 per class, errors, source divergence and fallback state.
- The table is a labelled scroll region that the keyboard can reach, with a caption and row and column headers, at 390px as at desktop width.
- An unknown state never reads as healthy, connected or 0 blocks behind. The last verified block stays, with its time.
- When stored health could not be read, or none is stored, the page says so. That is what production shows today, because nothing writes stored health yet.
- "Finalized checkpoint" in the serving facts is now "Last verified block": the value is the latest verified head, not a finalized one.

Tests: `test/endpoint-health-admin.mjs`, `test/endpoint-health-browser.cjs`.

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

## Session 08 queue additions (S08-059, 060, 083 to 086)

| Task | What the view does | Checked by |
|---|---|---|
| S08-083 | It labels where an endpoint runs: "On-premises node", "Private VM", "External hosted RPC". The value is `provider_endpoints.hosting` (migration 0038, on main via #461). A NULL value reads "Hosting not recorded", and an unknown value is never mapped to a guessed kind. | `S08-083` checks |
| S08-084 | A wrong-network endpoint has its own state, "Wrong network: the node reports a different chain". It is separate from failed verification and from health. Role denial, expired step-up, unavailable and session ended remain four different gates. | `S08-084` checks |
| S08-085 | It shows the routing revision in force and the revision the router reports serving, side by side. The comparison reads in sync, behind (the current revision is not applied there yet), or unreported. Node detail shows the last verified checkpoint (block and shortened hash) and the fallback state. With no revision data it makes no revision claim. | `S08-085` checks |
| S08-086 | Fleet and history tables are labelled, keyboard-focusable scroll regions with a caption, column headers and row headers, at 390px as at desktop width. | `S08-086` checks |
| S08-059 | Every #359 workflow state has a label. Five use #427's glossary wording (`state_*`) exactly. The glossary has no entry for `verification_failed`, `canary` or `serving`, so this view words those three. That list is checked exactly, so a new glossary entry or a new state fails the suite until it is reconciled. | `S08-059` checks |
| S08-060 | `renderTransitionDenied(status, body)` turns a refused #359 node action into what was refused and what can happen next. It uses `NEXT_BY_STATE`, taken from #359's `TRANSITIONS`, plus worded codes (`approver_is_registrant`, `shadow_report_*`, `version_conflict`, …). Unknown codes and states are never echoed. Role denial, step-up and session end still go to the gate. This view performs no actions, so the renderer is there for the console page that will; nothing calls it yet. | `S08-060` checks |

Mutations for these checks, each applied and reverted by hand:

| Mutation | Checks failed |
|---|---|
| Unknown hosting guessed as on-prem | 1 |
| Revision always reads in sync | 1 |
| Refused state echoed | 1 |
| Scroll region not focusable | 1 |
| Raw state code shown | 1 |
| Wrong network worded "Failed" | 1 |
| `forbidden` explained instead of gated | 1 |

## Not in this slice
- Linking the page from the console tab bar (`admin/index.html`), requested through #200 and the console owners.
- A signed receipt. #357 chains rows by hash, and signing needs a key decision that is not in this lane.
- Model promotion, the incident/rollback timeline (not designed yet) and any mutation.

## Run
```bash
node test/admin-nodes-view.mjs
```
