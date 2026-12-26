# Research review queue (#235)

Module: `worker/lib/review-queue.js` (pure). Tests: `test/review-queue.mjs`.
Contract version `1.0.0`.

Tables: migration 0053. Daily producers: `review-queue-producers.md`. Staff
routes and page: "Routes" below, off by default.

## Item

`{ id, type, subject_id, cause_key, reason, source, links {evidence_id?,
override_id?, snapshot_id?…}, created_at, due_at, state, holder, resolution,
version }`. Items are frozen. Every change returns a new object at
`version + 1`.

Types: `evidence_review_due`, `override_expiring`, `correction_request`,
`reconciliation_finding`, `withheld_missing_fact`, `model_card_review_due`,
`model_monitoring_breach`.

States: `open → claimed → (open | resolved | dismissed)`; `open → resolved |
dismissed`.

## One creation contract

`createItem(items, { type, subject_id, cause_ref, reason, source, due_at?,
links? }, now)`. Producers call this; the queue computes no findings.

- `cause_key = type | subject_id | cause_ref`. If an item with that key is open
  or claimed, it is returned with `created: false`. A duplicate cause never
  opens a second item. Once resolved or dismissed, the same cause may open a
  new one.
- Automatic producers, run on a schedule with no manual action:
  - `evidenceDueRequests(evidence, now)`: evidence at or past `review_by` (not
    superseded). The cause is `id@review_by`. `review_by` may be epoch
    milliseconds or an ISO 8601 timestamp (added 2026-12-16).
  - `overrideExpiryRequests(overrides, now, notice_ms = 14 days)`: active
    overrides within the notice period. The cause is `id@expires_at`.

## Transitions

`transition(item, { type, reason?, resolved_by? }, { actor, now, if_match,
authorize, writeAudit })` checks, in order:

1. No actor → 401.
2. Unknown action → 400.
3. `authorize(role, action, item_type)` false → 403.
4. `if_match` ≠ version → `409 stale_version`, with the current state and
   holder.
5. Wrong state → `409 invalid_transition`, with the holder.
6. An item claimed by someone else → `409 claimed_by_other`, with the holder.
   One exception: when the holder may no longer act on it (suspended, deleted,
   or without the permission), someone who may can `claim` it. The entry keeps
   the former holder and has `takeover: "holder_without_access"`. The route
   reads the holder's access for each request (`worker/lib/holder-access.js`)
   and answers 503 when it cannot.
7. `resolve` needs `resolved_by {kind, id}`, a link to the record in the owning
   workflow (`422 resolution_link_required`). The queue stores the link, never
   the decision. `dismiss` needs a reason (`422 reason_required`).

Every attempt is written to the audit log with the actor, role, time,
before/after and reason. A refused attempt is logged with `refused: <error>`.
If the audit write fails, an allowed transition fails
(`500 audit_write_failed`). Concurrent claims resolve through the store's
compare-and-set on `version`; the loser's retry sees the holder.

## Views

- `subjectView(item, registry)`: `active`, `merged` (with `merged_into`),
  `retired` or `unknown` (#152).
- `linkedEvidenceState(item, lookup)`: `current`, `superseded` (with
  `superseded_by`) or `missing`.
- `itemPermissions(item, role, authorize, now, { user_id?, registry? })`:
  what this role may do with the item type, with `overdue` and a `reason`
  when it can do nothing. The item is shown but not actionable. It also gives
  `actionable` and, per action, `actions.<claim|release|resolve|dismiss> =
  { allowed, reason, holder? }` for this user now, by the same rules as
  `transition()` (a test compares the two on every fixture). Reasons
  (`NOT_ACTIONABLE_REASONS`): `role_not_permitted`, `subject_unknown`
  (registry injected and the subject is not in it), `final_state`,
  `claimed_by_other` (with `holder`), `already_holder`, `not_claimed`.
- `queueMetrics(items, now)`: per type, counts by state, `overdue`, and
  `oldest_active_age_ms` for the operations console. No service level is set
  here.
- `publicResearchStatus(items, subject_id)` returns `{ research_pending }`
  only. The public site never sees queue internals.

## Routes

`worker/handlers/review-queue.js`. Tests: `test/review-queue-routes.mjs`, and
`test/review-queue-a11y.cjs` for the page `/admin/review-queue/`.

| Route | Needs |
|---|---|
| `GET /api/v1/review/items` | `universe.read`. Parameters: `reviewer-api.md`, "List queries" |
| `GET /api/v1/review/items/{id}` | `universe.read`. The item and its history |
| `POST /api/v1/review/items/{id}/actions` | `universe.read` and the permission for the item's type. `If-Match: <version>`, `{ type, reason?, resolved_by? }` |

**Off by default.** The dispatcher answers its typed 404 until
`REVIEW_QUEUE_API_ENABLED` is exactly `"true"`. The variable is not set anywhere.

**Who may act.** Whoever may make the decision an item asks for:

| Type | Permission |
|---|---|
| `evidence_review_due`, `withheld_missing_fact` | `universe.configure` |
| `override_expiring` | `evidence.override` |
| `correction_request`, `reconciliation_finding` | `corrections.apply` |
| `model_card_review_due` | `model.propose` |
| `model_monitoring_breach` | `model.propose` |

These permissions are held by roles only. While `AUTHZ_MODE` is `legacy` or
`dual` they are not in force for the admin flag, so everyone gets 403. The
queue opens with the `roles` mode (#239).

**What resolves an item.** `resolved_by` names a stored record about the same
subject: `inclusion_decision`, `risk_override` (recorded) or
`risk_override_revocation`. The record that raised the item is refused. Other
kinds have no store yet and are refused, so items of the other four types can
be dismissed with a reason but not resolved.

**History.** A change and its entry commit in one batch, under the same version
condition. A refused attempt by staff is recorded on the item. Callers without
`universe.read` get the same 403 for any id. They leave one entry an hour in
total, without an account id, because the history can be neither pruned nor
erased with an account. A reason is limited to 500 characters, and credentials
in it are redacted.

**To turn it on (owner):** migration 0053 applied, `AUTHZ_MODE` set to `roles`,
`REVIEW_QUEUE_API_ENABLED` set to `"true"`. A link to the page from the console
belongs in the same change.
