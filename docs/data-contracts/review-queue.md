# Research review queue (#235)

Module: `worker/lib/review-queue.js` (pure). Tests: `test/review-queue.mjs`.
Contract version `1.0.0`.

**Status: queue state only.** Tables and routes (to be registered in #200),
the console UI (#125 shell), the durable audit write (#236) and the role model
(#239) are not part of this slice. Authorization and the audit writer are
injected.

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
