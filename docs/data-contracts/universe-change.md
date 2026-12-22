# Universe configuration gate (#241)

Status: draft, `universe-change/1`; route `1.0.0`. This is the write side of #241 sections 1 and 3 (universe inclusion/exclusion and source enablement): a pure decision, and an API route that commits each accepted change with its audit row. It adds no console control and no binding, and it enables no source by itself.

- Gate: [`worker/lib/universe-change.js`](../../worker/lib/universe-change.js), test [`test/universe-change.mjs`](../../test/universe-change.mjs)
- Route: [`worker/handlers/admin/universe-change.js`](../../worker/handlers/admin/universe-change.js), test [`test/universe-change-route.mjs`](../../test/universe-change-route.mjs) (real schema, sessions, roles and audit chain; synthetic fixtures, offline)
- Table: [`migrations/0063_universe_source_uses.sql`](../../migrations/0063_universe_source_uses.sql)
- Read side, already on main: [`admin-sources-view.md`](admin-sources-view.md) (#448) and [`source-monitor.md`](source-monitor.md) (#430)

## What it reuses, and what it does not decide

| Concern | Owner | How the gate uses it |
|---|---|---|
| Who may change the universe | #239 role model (`permissions.js`, on the #359 stack) | The caller passes `authorize(principal, "universe.configure", …)`. The gate refuses when it is absent (`authorization_unchecked`), for another permission (`wrong_permission`) or denied (`forbidden`). |
| When step-up applies | #242 (`step-up.js`, on the #359 stack) | The caller passes the `checkStepUp` result. Absent → `step_up_unchecked`; required and not satisfied → `step_up_required`. |
| Inclusion decisions and reason codes | #117 [`inclusion.js`](../../worker/lib/inclusion.js) | `subject.set` uses its `DECISIONS` and reason lists. An accepted change returns `override_record`, the steward override `recordDecision()` takes. The test applies it to the real store. |
| Licence basis | #195 [`licence-register.js`](../../worker/lib/licence-register.js) | `basisGap()` uses `effectiveState()` and the redistribution classes. |
| Source activation | #785–#787 [`source-activation.js`](../../worker/lib/source-activation.js) | `source.enable` also needs `evaluateSource(...).activation.allowed`. Reachability is never consulted. |
| Audit row | #236 [`audit.js`](../../worker/lib/audit.js) | An accepted change returns `audit`, the arguments for `buildAuditRow()`. The reason limit is `REASON_MAX`. |

The gate imports neither `permissions.js` nor `step-up.js`, and edits no shared file, so it is safe on `main` before #359 merges. Section 9 of the test checks the real `MATRIX` once `permissions.js` is on the base: `data_steward` holds `universe.configure`, while `analyst` and `auditor` hold only `universe.read`. Run against #359 @ `c0bdeeca`, the suite passes 58/58.

## Changes

| Kind | Fields | Effect when accepted |
|---|---|---|
| `subject.set` | `subject {subject_type, subject_id}`, `decision` (`included`, `excluded` or `unranked`; not `pending`), `reason_code` (from the exclusion list for `excluded`, from the unranked list for `unranked`, none for `included`), `expires_at` (after now, at most 366 days ahead) | A steward override for `inclusion.recordDecision()` |
| `source.enable` | `source_id`, `use` (one of `source-activation` `USES`) | Turns the source on for that use only |
| `source.disable` | `source_id`, `use` | Turns it off. It needs no basis, because switching a source off is never blocked by missing evidence. It still needs the permission, a reason and step-up. |

Every change carries `base_version`. A change made against a version that is no longer current is refused with `conflict` and the current version. This is the console's conflicting-change state.

## Order of refusal

Each refusal has one code. Checks run in this order:

1. `malformed_change` with `field`
2. `reason_required` (whitespace does not count)
3. `authorization_unchecked`, `wrong_permission`, `forbidden`
4. `step_up_unchecked`, `step_up_required`
5. `conflict`
6. `source.enable` only: `basis_missing` with `missing_field` and `detail`, then `activation_blocked` with `blockers`
7. `no_change` (enabling an enabled use, or disabling a disabled one, is not audited)

## Recorded basis

A source has a recorded basis for a use when its licence register entry passes every check below. The refusal names the first field that is missing.

| `missing_field` | Refused when |
|---|---|
| `licence_id` | The source names no entry, the register has no such entry, or the entry is for another source |
| `state` | The entry is not in force at `now`: proposed, under review, expired or terminated |
| `effective` | The entry is marked active but has no effective date, so it is not yet in force |
| `redistribution` | The licence class excludes the use's channel (for example, `display_only` for `institutional_api`) |
| `decision_ref` | No owner decision is recorded. `registerProblems()` already rejects such a register; the gate refuses as well, in case an invalid one is loaded. |
| `reviewer` | No reviewer role is recorded |
| `upstreams` | No upstream lineage is recorded |

A recorded basis means that a review is on record. It does not mean that a use is lawful or compliant. No output of the gate says either; the test checks every refusal and acceptance for that wording.

## Preview

`previewUniverseChange()` returns the diff, or the refusal that does not depend on the caller (shape, conflict, basis, activation). It writes nothing and returns no audit input or override record, so an analyst or auditor holding `universe.read` can see what a change would do.

## Audit actions

These rows are in `audit.js` `ACTIONS`. `test/universe-change.mjs` fails if they differ from the gate's `AUDIT_ACTIONS`.

| Action | Criticality | Resource | Allowlisted fields |
|---|---|---|---|
| `universe.subject.set` | critical | universe | `decision`, `reason_code`, `override_expires_at`, `version` |
| `universe.source.enable` | critical | universe | `enabled`, `use`, `licence_id`, `version` |
| `universe.source.disable` | critical | universe | `enabled`, `use`, `licence_id`, `version` |

## Route

| Method and path | Permission | Body |
|---|---|---|
| `POST /api/admin/universe/changes/preview` | `universe.read` | `{ change }` |
| `POST /api/admin/universe/changes` | `universe.configure` | `{ change, reason, step_up_grant? }` (the reason may also come in `x-audit-reason`, the grant in `x-step-up-grant`) |

Route wiring in `worker/index.js` is requested on #200. Until it is wired, the handlers are reached only by their tests.

**Owner-decision boundary.** `docs/dev/node-ops-role-decision.md` keeps the console UI read-only and exercises actions at API level. This route follows that: it adds no control, and `universe-read.js` is unchanged.

**Version.** Each target has a version:
- a subject's version is the number of `inclusion_decisions` rows it has;
- a source use's version is its `universe_source_uses.version` (0 when there is no row).

A change names its `base_version`. The batch starts with a `batch_guards` compare-and-swap (migration 0035), so a writer that read an older version loses with `409 version_conflict`, and neither the change nor its audit row is written.

**One batch.** Every accepted change is written in one batch through `recordAudited`, containing:
- the audit row;
- the step-up consumption, when step-up applies;
- the version guard;
- the change itself, which is either `inclusion.prepareDecision()` (the same statements `recordDecision()` commits) or one `universe_source_uses` upsert.

| Response | When |
|---|---|
| 200 `{ kind, new_version, diff, audit_seq }` | Accepted and committed |
| 400 `malformed_change`, `reason_required` | Shape; reason |
| 401 / 403 | No session; no permission (`requirePermission`) or `forbidden` from the gate |
| 403 `step_up_required` / `step_up_unavailable` | The step-up check's own body |
| 404 `subject_not_catalogued`, `source_not_found` | A subject with no inclusion decision yet; no `providers` row |
| 409 `conflict`, `version_conflict`, `no_change`, `activation_blocked`, `source_not_active` | Stale version (before or inside the batch); nothing to change; activation blockers; enabling a paused or retired provider |
| 422 `basis_missing` with `missing_field` | No recorded licence basis |

**What fails closed in production today:**
- `AUTHZ_MODE=legacy`: `universe.configure` is still a `planned` permission, so legacy admins are refused until the permissions owner marks it `existing`.
- The #195 licence register and the source-activation context have no store. The handler takes them as injected `deps`, and without them every `source.enable` is refused (`basis_missing`, then `activation_blocked`).
- `STEP_UP_POLICY["universe.configure"]` is `required: false`. The route calls `checkStepUp` anyway, so an owner decision to require step-up (#242) takes effect with no code change. The test injects a stricter checker to show that a refusal writes nothing.

## Not covered here (#241 acceptance still open)

- Router wiring (#200).
- The four console sections and their contract test against the router, keyboard use and 390px layout.
- Console coverage totals equal to the published snapshot's totals.
- Freshness rows from the alert evaluation function: alerts still use a provisional grace period until the #109 budgets land.

## Mutations (each makes the suite fail)

| Mutation in `universe-change.js` | Checks failing |
|---|---|
| Skip the `forbidden` refusal | 3 |
| Skip the step-up refusal | 1 |
| Skip the basis check | 9 |
| Skip the `reviewer` field | 1 |
| Skip the activation check | 3 |
| Skip the version conflict | 1 |
| Skip the reason check | 1 |

| Mutation in the route | Checks failing |
|---|---|
| Drop the source version guard | 3 |
| Drop the subject version guard | 2 |
| Allow enabling a paused source | 1 |
| Allow an uncatalogued subject | 1 |

Gating apply with `universe.read`, or ignoring a step-up refusal in the handler, fails no check: the gate refuses again with the same code (defence in depth).
