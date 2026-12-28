# Read-only universe, coverage, licences and freshness view (#241)

Version 1.0.0. History: 1.0.0 (2026-12-15) first version, read-only.

The read side of all four #241 sections. The console stays read-only (owner decision on #244), so there is no mutation, no write control and no write route here.

Files:
- `worker/handlers/admin/universe-read.js`: `handleAdminUniverseRead(request, env, { now })` and `universeReadModel(env, { now })`.
- `assets/js/admin-universe-view.js`: pure renderers. `renderUniverse(body, { httpStatus })` returns HTML; it makes no requests. It also exports the shared helpers the models and incidents views use (`count`, `recorded`, `when`, `table`, `renderReadGate`). `table(id, title, columns, items, rowAttrs)` builds a static table through the shared `DefiTable` module (`assets/js/data-table.js`, #535), so these three views add no table markup of their own (`test/table-markup-baseline.mjs`).

Tests: `test/admin-universe-view.mjs`.

## Request
`GET /api/admin/universe` (route requested from S03 through #200; not wired yet).

| Case | Status | Body |
|---|---|---|
| Any method other than GET | 405, `Allow: GET` | `{ success: false, error: "method_not_allowed" }`. Nothing is read. |
| No session | 401 | from `requirePermission` |
| No `universe.read` | 403 | from `requirePermission`; no section data |
| Allowed | 200 | below |

`universe.read` is held by `model_publisher`, `data_steward`, `analyst` and `auditor` (`worker/lib/permissions.js` MATRIX). It is still marked `planned` there, so in `AUTHZ_MODE=legacy` a legacy admin is refused until the permissions owner marks it existing.

## Response (200)
```
{ success: true, contract_version: "1.0.0", read_only: true, generated_at,
  sections: { universe, coverage, licences, freshness } }
```
Each section is read on its own. A section that cannot be read is `{ status: "unavailable" }` and carries no server text; the others still answer.

### universe
`status`: `populated` | `empty` (nothing catalogued) | `unavailable`.
- `policy_version`: `policyAt(now)` from `worker/lib/inclusion.js`.
- `counts`: `inclusionCounts()` (`included`, `unranked`, `excluded`, `pending`, `catalogued`, `undecided`).
- `queue`: current excluded and unranked decisions with reasons, class, chains, decided time, decided-by kind and review date.
- `pending_corrections`: correction requests whose latest action is received, needs-evidence or under-review; `null` when it cannot be counted.

### coverage
`status`: `populated` | `partial` (some cohorts unreadable, named in `unavailable_cohorts`) | `none_yet` (no published snapshot) | `unavailable`.
Per cohort: the latest `published` snapshot header (`n_catalogued` … `n_pending`), its `coverage_metrics` rows mapped field for field as `GET /api/v1/coverage` maps them, withheld rows counted by reason, and `trend` (the `*` metrics beside the previous published snapshot's ratio, or `null`).

### licences
`status`: `populated` | `empty` | `unavailable`.
- `register`: `{ status: "not_built", issue: "#195", entries: null }`. The licence register has no store yet.
- `sources`: one row per `providers` row: `licence_id` (or `null`), `basis` with `terms_ref`, `permitted_uses`, `attribution`, `review_date`, `owner`, `reviewed_by` (all `null` until #195 exists), and `public_output_missing`: the fields that would have to be recorded before the source could be enabled for public output (`licence_id`, `licence_register_entry`). This states what is missing; it enforces nothing.

### freshness
`status`: `populated` | `partial` (job history unreadable) | `unavailable`.
`rows` are `freshnessReport()` from `worker/lib/freshness.js`, unchanged, plus `owner_job`, `owner_issue`, `as_of_source`, and `backlog`, `oldest_item_at`, `quarantined_inputs` (all `null`: not recorded anywhere yet). `freshness()` is the same evaluator the source monitor's stale check uses. As-of times come from the last successful `job_runs` row of the dataset's owner job, only when that job is in `JOB_CATALOG`; otherwise `as_of` is `null` and the row reads unknown.

## Rendering rules (asserted)
- An unknown count reads "Unknown", never 0; a missing value reads "Not recorded". An empty registry shows no counts.
- Coverage that is not available reads "Not available", never 0%. A stored ratio is shown by moving the decimal point, with no float rounding.
- The register reads as not built; each basis cell reads "Not recorded"; each source says "Cannot be enabled" and names the missing fields. No text says terms were checked or met.
- Freshness labels map the evaluator's result; neither the handler nor the view compares an age with a budget.
- 401 reads "Sign in required" and links to sign-in, which leads back to this page; 403 and 404 read "Not found" (never a sign-in prompt); other failures read "Service unavailable … not an empty result". No server text is echoed.
- No control, form or inline handler; every table has column headers; all text is escaped.

## Not in this slice
- Universe include/exclude/reclassify, licence edits and source enablement: write paths, excluded by the read-only decision.
- Keyboard-only and 390px checks: browser work, once S03 places the page.

## Run
```bash
node test/admin-universe-view.mjs
```
