# Universe configuration gate (#241)

Status: draft, `universe-change/1`. This is the write side of #241 sections 1 and 3 (universe inclusion/exclusion and source enablement) as a pure decision. It adds no route, table, migration, binding or console control, and it enables no source.

- Code: [`worker/lib/universe-change.js`](../../worker/lib/universe-change.js)
- Test: [`test/universe-change.mjs`](../../test/universe-change.mjs) (synthetic fixtures, offline)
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

## Audit actions requested for the route

When a route is added, these rows go into `audit.js` `ACTIONS`. The test passes while they are absent, and when they are present unchanged. It fails if they differ.

| Action | Criticality | Resource | Allowlisted fields |
|---|---|---|---|
| `universe.subject.set` | critical | universe | `decision`, `reason_code`, `override_expires_at`, `version` |
| `universe.source.enable` | critical | universe | `enabled`, `use`, `licence_id`, `version` |
| `universe.source.disable` | critical | universe | `enabled`, `use`, `licence_id`, `version` |

## Not covered here (#241 acceptance still open)

- The route, the audited D1 write (the gate's output plus `commitAudited`) and the stored universe version: these come after #359.
- The four console sections and their contract test against the router, keyboard use and 390px layout.
- Console coverage totals equal to the published snapshot's totals.
- Freshness rows from the alert evaluation function.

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
