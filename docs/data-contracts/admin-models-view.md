# Read-only model validation and promotion view (#244 section 2)

Version 1.1.0. History: 1.1.0 (2026-12-26) `truncated` and the blocker `evidence_not_fully_read`; 1.0.0 (2026-12-15) first version, read-only.

Shows each model version's gate results, validation evidence, review and canary, and one promotion and rollback timeline. The console stays read-only (owner decision on #244): proposing, approving, promoting and rolling back remain library calls in `worker/lib/model-change.js`.

Files:
- `worker/handlers/admin/models-read.js`: `handleAdminModelsRead(request, env)`, `modelsReadModel(db)`, `promotionBlockers()`.
- `assets/js/admin-models-view.js`: pure renderers, `renderModels(body, { httpStatus })`.

Tests: `test/admin-models-view.mjs`.

## Request
`GET /api/admin/models` (route requested from S03 through #200; not wired yet). Non-GET is 405 with `Allow: GET` before anything is read. 401 without a session; 403 without `model.read` (held by `model_publisher`, `data_steward`, `analyst`, `auditor`; still marked `planned`, so legacy admins are refused in `AUTHZ_MODE=legacy`). A failed read is 503 `{ success: false, error: "unavailable" }` with no server text.

## Response (200)
```
{ success: true, contract_version: "1.1.0", read_only: true, status: "populated" | "empty", versions: [...], timeline: [...], truncated: [...] }
```

The view reads the newest 5,000 rows of each evidence table. `truncated` names the tables that have more; it is empty otherwise.

Each `versions[]` entry is `listModelsPublic()` (`worker/lib/model-registry.js`) plus:

| Field | Source |
|---|---|
| `candidate_state` | `candidateState()` (model-change) |
| `proposer_role` | `model_versions.author_role` |
| `review`, `two_person` | latest `model_change_reviews` row; `two_person` is false when the reviewer role equals the proposer role |
| `gate` | `{ applies, passing, missing }` from `gateMissing()` (class-gate), the check `promote()` and `transition(..., { gate })` apply. Legacy versions: `applies: false`. |
| `validation` | `model_shadow_runs`: count, `report_ref` (the replay reference; `null` when `pending` or absent), `completed_at`, `compared_with` |
| `canary` | plan recorded; number of guardrail halts |
| `promotion` | the `model_promotions` row with its changelog, or `null` |
| `promotion_blockers` | for a version in canary: the refusals `promote()` would raise, in its order (first `evidence_not_fully_read` when the guardrail events or model cards were cut, because a refusal may be in the part not read; then `halted_by_guardrail`, `gate_not_passed` with the missing artifacts and, once the governance cutover is recorded, the missing #526 review and #527 validation items, `review_required`, `review_base_changed`, `card_changed_after_review`); `null` when promotion is not the next step. The test checks the first code equals `promote()`'s own refusal. |

`timeline[]`: reviews, transitions, promotions, rollbacks and guardrail halts in time order, each with `at`, `kind`, `version_id`, `actor_role`, `reason` and kind-specific fields (`from`/`to`, `restored_version_id`, `previous_version_id`, `metric`/`observed`/`limit`).

## Rendering rules (asserted)
- A failing gate names each missing or failing artifact; legacy versions read "Outside the gate (legacy registration)".
- A pending or absent validation report reads "Validation report: Not recorded", never a pass.
- A review by the proposer's role is flagged.
- The rollback row names the restored version.
- No control, form or inline handler; tables have column headers; all text is escaped; gates echo no server text.

## Known gap (library, not this view)
`promote()` does not require a #118 validation report: only the database's change-control trigger requires a shadow run before canary, and its `replay_ref` may be `pending`. The view shows a pending report as not recorded; making a report a promotion precondition is a change to `worker/lib/model-change.js` for its owner.

## Run
```bash
node test/admin-models-view.mjs
```
