# Owner lifecycle (#243)

Code: `worker/lib/owner.js`, `worker/handlers/admin/owner.js`, `worker/lib/roles.js` (revocation).
Schema: `migrations/0031_owner_lifecycle.sql`. Tests: `test/owner-lifecycle.mjs`.
Builds on roles (#239), step-up (#242) and durable audit (#236).

## States

| State | Meaning |
| --- | --- |
| `uninitialised` | No durable owner. The only thing available is the bootstrap ceremony. |
| `one_owner` / `multiple_owners` | One, or more than one, **durable owner**. A durable owner is an active, unscoped `owner` assignment with no expiry, held by a principal who is not suspended. |

## Bootstrap ceremony

1. **Nomination.** Configuration nominates the candidate. `ADMIN_BOOTSTRAP_ADDRESS` is the same value that currently
   grants the legacy admin flag when the user row is created. Nomination grants no role.
2. **Challenge.** The nominee, signed in, asks for a step-up challenge for
   `roles.grant / {principal_id: self} / {role_id: "owner", bootstrap: true}`. The challenge handler issues
   this one challenge to the nominee, and only while the environment is uninitialised.
3. **Ceremony.** The nominee signs the statement, verifies it, and calls `POST /api/admin/owner/bootstrap`
   with `{reason, step_up_grant}`. Step-up is always required here, whatever `STEP_UP_ENFORCE` says.
4. **Commit.** One batch writes four things together: the owner assignment, the `owner_bootstrap` record (keyed by
   `AUDIT_ENV`, which must be set), the step-up consumption, and the audit row (`owner.bootstrap`, including
   `step_up_json`).

A second ceremony in the same environment is refused with **409 `already_bootstrapped`**. A trigger enforces this even
if the application check is skipped, and the refusal is audited. A non-nominee gets **403 `not_nominated`**,
also audited. The `owner_bootstrap` record is immutable.

## Last-owner guard

Once bootstrapped, at least one durable owner always remains. Database triggers abort any write that would leave none,
inside the writer's own transaction:

| Path | How |
| --- | --- |
| Revoke the assignment | `revokeRole` |
| Revoke all of a principal's roles | `revokeAllRoles` |
| Set an expiry on it | `changeRole` |
| Re-scope it | `changeRole` |
| Change its role or principal | direct update |
| Delete the assignment | direct delete |
| Suspend the user | `PATCH /api/admin/users/{id}` with `suspended: true` |
| Delete the user | account deletion |

API paths answer **409 `last_owner`**, and each refusal writes an audit row with `outcome = failed` and
`[refused: last_owner]` in the reason. If two concurrent revocations of the last two owners race, exactly one
succeeds.

Owners whose assignment has an expiry never count towards the invariant. So an owner can lapse with time only when a
durable owner remains, and expiry can never empty the system.

Account deletion (`handleAccountDelete` in `worker/index.js`) performs several independent deletes. The database
refuses the final `DELETE FROM users` for the last owner. The handler should also call
`wouldRemoveLastOwner(db, userId)` first, so it refuses before erasing anything. That one-line preflight is
deferred to the `worker/index.js` coordination on #200.

**Future migrations:** rebuilding `users` or `role_assignments` (for example `CREATE … AS`, `DROP`, `RENAME`) drops
these triggers, so the migration must recreate them.

## Revocation

Revoking a single role, or all roles of a principal with `POST /api/admin/roles/principals/{id}/revoke-all`, takes
effect immediately and requires a reason. The same batch also:
- deletes the principal's sessions, so their next request is 401; and
- cancels every step-up challenge or grant the principal holds, so a replayed grant is refused.

`role.revoke_all` records the role ids, the count revoked, the sessions ended and the grants cancelled.
Assignments can carry an expiry (#239). Revoking a principal's dependent connector credentials by reference waits
for #115/#210.

## Not in this slice

- **Recovery** for a lost key, a compromised key or an unavailable owner, including the waiting period,
  verification against the private record, and notification of every privileged principal. This needs #237 and #238.
- **Identity-link requirement** for "verified" owners. This needs #238; "unlink identity" becomes a guarded path
  once identity links are modelled.
- **Route wiring** and the account-deletion preflight in `worker/index.js`, deferred via #200.
- **Retiring the implicit flag on row creation,** and the `threat_model.md` / `SECRETS.md` updates. Per the issue's
  rollout, the legacy path stays until the designated owner completes the ceremony and a rehearsal on synthetic
  identities.
- **The rehearsal runbook** and its dated result.
