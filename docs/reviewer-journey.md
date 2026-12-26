# Reviewer journey: alert to disposition (#225)

This is the build record for the #225 journey: a reviewer opens an alert,
sees what changed and whether the model or the market changed it, attaches
a reproducible report, and records a decision that stays auditable. The
frames are on the #216 Claude Design canvas (page 4, "Reviewer", desktop and
390px). Wherever this document and those frames disagree, the frames win and
this document is wrong.

**Status:** every step has a pure module and a passing suite on main. Every
step is **fixture-only**: the reviewer handlers return `{ status, body }` over
an in-memory store; no reviewer route, table or durable audit table is wired
(S03 #200; durable audit #236, S08). The incident and report pages render
fixture payloads and show "unavailable" on the served site.

**Outstanding:**
- [ ] **Walkthrough with at least three reviewers on the synthetic incident
  set**, completion and time recorded (tasks T6–T8 in
  `docs/discovery/task-list.md`). **Owner. Not run.**
- [ ] Sign-off by the product, risk research and security owners and the
  #117 owner. **Owner.**
- [ ] **Disposition vocabulary** (below): the build uses the causes in the
  frames; the issue proposed a different list. **Owner decision (#225).**
- [ ] **Who may assign an incident to someone else** (below). **Owner
  decision (#232/#225).** The build defaults to the least-privilege option.
- [ ] The incident queue page (the list handler exists; the page needs the
  list route, S03).

## Journey map

| # | Step | Module | Page | Proof |
|---|---|---|---|---|
| 1 | Alert events become incidents: one subject, events within 30 minutes join one incident; a duplicate pair is one incident; a coverage-only group asserts no rating change | `worker/lib/incidents.js` `groupIncidents` | — | `test/incidents.mjs` |
| 2 | Queue: filter by status, severity, subject type, class, attribution, assignee and age; sort; keyset cursor; bulk acknowledge (per target, `207` when some are refused) | `worker/lib/reviewer-list.js`, `reviewer-api.js` `listIncidentQueue`, `bulkAcknowledge` | queue page **not built** (route S03); saved queue views: `view-state.js` `incident_queue` | `test/reviewer-api.mjs`, `test/view-state.mjs` |
| 3 | Take the incident: assign yourself (or, under the `any_reviewer` policy, an eligible reviewer); clear it when handing back | `incidents.js` `assign`, `reviewer-api.js` `assignIncident` | — | `test/incidents.mjs`, `test/reviewer-api.mjs` |
| 4 | Incident detail: rating and band before and after, with snapshot and model ids on each side | `incidents.js` `attribute` | `/research/review/incident/` (`assets/js/reviewer-incident.js`) | `test/reviewer-incident.mjs` |
| 5 | Change attribution: model, coverage and input parts as separate labelled quantities that sum to the total; "cannot attribute" with the reason and no numbers; replay from stored snapshots | `incidents.js` `attribute`; `reviewer-api.js` `replayAttribution` | incident page | `test/incidents.mjs`, `test/reviewer-incident.mjs` |
| 6 | Evidence diff: added, removed, aged out, changed, disagreeing | `incidents.js` `evidenceDiff` | frames only | `test/incidents.mjs` |
| 7 | Generate a reproducible report from the incident | `worker/lib/report-record.js` (`incident` type, `incident_id` in the hashed inputs) | report page `/research/review/report/` shows id, type, subject, issued time, inputs, hash and verification | `test/report-record.mjs`, `test/reviewer-report.mjs` |
| 8 | Attach the report to the incident (both ways, hash-verified) and see each attachment re-verified | `reviewer-api.js` `attachReport`, `incidentReports` | frames only | `test/reviewer-api.mjs` |
| 9 | Download in HTML, CSV, JSON or PDF; every format carries report id, hash, as-of, model versions and citations and regenerates byte for byte | `worker/lib/report-render.js` | download on the report page is the stored JSON today | `test/report-render.mjs` (runner line requested) |
| 10 | Record a disposition: code, required reason, optional follow-up date and links | `incidents.js` `applyAction`; `reviewer-api.js` `incidentAction` | incident page form | `test/incidents.mjs`, `test/reviewer-incident.mjs` |
| 11 | Close, or reopen with a reason; history stays append-only and hash-chained, refusals included | `reviewer-store.js` `append`, `verifyChain`; `recordHistory` | incident page history | `test/reviewer-api.mjs`, `test/reviewer-incident.mjs` |
| 12 | Public check of a report's id and hash (no content) | `report-record.js` `publicVerify` | `/research/review/verify/` | `test/report-record.mjs`, `test/reviewer-report.mjs` |

## Disposition vocabulary (owner decision)

| Source | Codes |
|---|---|
| Built (`DISPOSITION_CODES`, provisional, the causes in the #216 frames) | `market_movement`, `model_revision`, `evidence_loss`, `data_error`, `false_positive`, `unresolved`, `escalated` |
| Proposed in #225 | `acknowledged`, `true_event`, `false_alarm`, `data_issue`, `model_issue`, `duplicate`, `no_action` |

Every code needs a reason (`422 reason_required`); a follow-up date and links
are optional. Reopen needs a reason. Every entry records actor, role, time,
before and after. The page's code list is pinned to `DISPOSITION_CODES` by
`test/reviewer-incident.mjs`, so a change to the list is one edit plus that
pin.

## Role boundary

| Action | Who (today) | Notes |
|---|---|---|
| Read queue, incident, attribution, history | reviewer whose scope covers the subject | Others get `403` (list) or `404` (record), with no data. |
| Acknowledge, disposition, reopen | in-scope reviewer | `If-Match` version; `409 stale_version` on conflict. |
| Assign | in-scope reviewer, under `assign_policy` | **Owner decision.** `self_only` (default): take an unassigned incident and hand it back; nobody assigns or displaces anyone else. `any_reviewer`: assign any eligible reviewer, checked by an injected eligibility function. |
| Attach a report | in-scope reviewer who may read the report | The report must name the incident in its hashed inputs. |
| Read a report | its owner, or an in-scope reviewer | Re-hashed on every read. |
| Delete a report | its owner | An attached report that is deleted shows as `deleted` on the incident. Whether that should be allowed is an owner/#114 question. |
| Public report check | anyone | `{ known, created_at }` only. |

Step-up requirements and the real role model are #117/#239 (S08). Until the
reviewer role exists, #232 restricts the queue to existing administrators.

## Screen × state matrix

| Screen | State | Built? | Evidence |
|---|---|---|---|
| Incident | not authorised (fails closed, no data) | built | handlers in `test/reviewer-api.mjs`; page in `reviewer-incident-a11y.cjs` |
| Incident | open, acknowledged, dispositioned, reopened | built | `reviewer-incident.mjs` form checks |
| Incident | attribution complete, partial (inconsistent parts flagged), unavailable, none stored | built | `reviewer-incident.mjs` |
| Incident | coverage-loss incident, no rating change asserted | engine | `incidents.mjs` |
| Incident, report | not found, which is also what "not yours" reads as: one neutral message and a link to the asset index | built | `reviewer-incident-a11y.cjs`; `reviewer-report-a11y.cjs` |
| Incident | concurrent edit conflict (`409`, entries kept, load the latest version; a replay of an attribution that has changed since is dropped) | built | `reviewer-incident-a11y.cjs` |
| Incident | an action the service refused, or did not answer: the reason in words, entries kept; no answer is "we cannot tell whether this was saved" | built | `reviewer-incident.mjs`; `reviewer-incident-a11y.cjs` |
| Incident | evidence diff, attached reports, assignee | frames only | handlers exist |
| Report | verified, corrected or superseded banner, inputs not retained, integrity failure | built | `reviewer-report.mjs` |
| Incident, report | service not available yet (a link to the asset index), or no answer ("Try again"); nothing was changed | built | `reviewer-incident-a11y.cjs`; `reviewer-report-a11y.cjs` |
| Report | deleted or expired (`410`, with a link to the asset index), regeneration refused | built | `reviewer-report-a11y.cjs` |
| Report | generating, failed, expired artifact | frames only | — |
| Queue | empty, loading, filtered with no matches, grouped incident | frames only | list handler in `reviewer-api.mjs` |

Both pages show reasons, refusals and history entries as sentences. The words
are in the page scripts; `test/reviewer-incident.mjs` and
`test/reviewer-report.mjs` read the codes from the Worker modules, so a new one
fails there first. A code without words gets a general sentence, and only the
browser console names it.

## API contract table (proposed paths)

| Route | Handler | Status |
|---|---|---|
| `GET /api/v1/review/incidents?status=&severity=&subject_type=&class=&attribution=&assignee=&min_age_ms=&sort=&limit=&cursor=` | `listIncidentQueue` | pure; route S03 |
| `GET /api/v1/review/incidents/{id}` → `{ incident }` | `readIncident` | pure; route S03 |
| `POST /api/v1/review/incidents/{id}/actions` (acknowledge, disposition, reopen) with `If-Match` | `incidentAction` | pure; route S03 |
| `POST /api/v1/review/incidents/acknowledge` | `bulkAcknowledge` | pure; route S03 |
| `POST /api/v1/review/incidents/{id}/assign` with `If-Match` | `assignIncident` | pure; route S03 |
| `POST /api/v1/review/incidents/{id}/reports` with `If-Match`; `GET …/reports` | `attachReport`, `incidentReports` | pure; route S03 |
| `POST /api/v1/review/incidents/{id}/attribution/replay` | `replayAttribution` | pure; route S03 |
| `GET /api/v1/review/history?ref=` | `recordHistory` | pure; route S03 |
| `GET /api/v1/reports/{id}`, `…/download?format=`, `POST …/verify`, `GET /api/v1/reports/verify?id=&hash=` | `readReport`, `renderReport`, `regenerateReport`, `verifyReportPublic` | pure; routes and table S03 |

## Synthetic incident set

`test/incidents.mjs` and `test/reviewer-api.mjs`: a model-only change, an
input-only change, a mixed change, a coverage loss, a duplicate pair, a
pre-lineage snapshot, and sessions for a reviewer, an ordinary user, a
revoked and an expired session. The payload examples the pages render are in
`test/fixtures/reviewer-api/payloads.golden.json`. All identifiers are
invented.
