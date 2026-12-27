# Steward decisions on correction requests (#158)

Status: draft, route `1.0.0`. This is the authorized side of the [corrections policy](../methodology/corrections.md). The public intake and log are in [read-api-v1.md](read-api-v1.md).

- Route: [`worker/handlers/admin/corrections.js`](../../worker/handlers/admin/corrections.js)
- Library: [`worker/lib/corrections.js`](../../worker/lib/corrections.js) (`prepareStewardAction`, `stewardQueue`)
- Test: [`test/corrections-admin.mjs`](../../test/corrections-admin.mjs) (real schema, sessions, roles and audit chain; synthetic fixtures, offline)

**Not reachable yet.** Three things are still needed:
1. The lines in `worker/index.js` (requested on #200).
2. The owner's move of admin routes to roles (`AUTHZ_MODE`, #239). Until then `corrections.apply` is a planned permission and an admin flag is refused.
3. The owner's step-up window (`STEP_UP_FRESHNESS_MS`, #242), if step-up is enforced for the `override` class.

## Routes

Both need `corrections.apply`, which only the data steward holds. Every answer is `no-store`.

| Route | What it does |
|---|---|
| `GET /api/admin/corrections?limit=&after=` | Open requests, oldest first. `limit` is 1 to 200, 50 by default. `next` is the `after` value of the next page, or null. |
| `POST /api/admin/corrections/{request_id}/decisions` | Records one decision: `{ decision, reason, step_up_grant? }`. |

The queue shows the claim and the note, because the steward has to weigh them. It never shows the reporter's contact details.

## Decision

| Field | Rule |
|---|---|
| `state` | `under-review`, `needs-evidence`, `received`, `accepted`, `rejected` or `duplicate`, as the policy's transitions allow. |
| `base_action_id` | The `action_id` from the queue. If the request has changed since, the answer is `409 stale_request` with the current state. |
| `category` | A published reason category. Required for `rejected`, `needs-evidence` and `duplicate`. |
| `disputed` | Optional. Shows the subject as disputed while the request is open. |
| `apply` | Acceptance only, and required: `{ op, args }`, one #152 lifecycle operation. It must concern the request's subject. Cataloguing a new asset and adding a provider mapping are not corrections and are refused; `correct-mapping` repairs a wrong one. For a class use `correct-class`, for a supply figure `correct-supply`, for an edge `correct-relationship` ([registry.md](registry.md)). |
| `evidence` | Acceptance only, and required: `{ url, observed_at, sha256? }`. **The URL is published with the change.** |
| `restatement_ref` | Acceptance only. A published rank snapshot revision that restates an earlier one. |

`reason` is the steward's own explanation. It is required and goes to the audit log only. The public change feed shows each registry event's reason, so the event gets the fixed text `correction <request_id>`.

## All or nothing

The decision, the registry change and the audit row are one batch. The batch starts with a guard on the request's latest action. If any part fails, or another steward decided first, nothing is stored. Before this change an acceptance wrote the registry first and the decision second, so a failure in between left a corrected record whose request still read as open.

## Refusals

| Status | `error` |
|---|---|
| 400 | `malformed` (with `field`), `reason_required`, `unknown_state`, `unknown_category`, `category_required`, `apply_required`, `evidence_required` |
| 401, 403 | No session; no permission; step-up |
| 404 | `request_not_found` |
| 409 | `stale_request`, `invalid_transition`, `version_conflict` (another decision was stored at the same moment), `registry_conflict` |
| 413 | `too_large` (over 16 KB) |
| 422 | `unrelated_change`, `restatement_not_found` |
| 503 | `audit_unavailable`: nothing was stored, try again |

## Not covered

- A console page for the queue.
- Reading a reporter's contact details. A steward who has to reply needs an audited read of its own.
- Undoing a merge or a split: the schema never reopens an ended row.
