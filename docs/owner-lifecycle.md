# Owner lifecycle (#243)

Version 5 (2026-12-24). History at the end.

Code: `worker/lib/owner.js`, `worker/handlers/admin/owner.js`, `worker/lib/roles.js` (revocation).
Schema: `migrations/0031_owner_lifecycle.sql`; recovery in
`migrations/0080_owner_recovery.sql`. Tests: `test/owner-lifecycle.mjs`, `test/restore-guards.mjs`.
Rehearsal runbook: `docs/rehearsals/2026-12-15-owner-lifecycle.md`.
Builds on roles (#239), step-up (#242) and durable audit (#236).

## States

| State | Meaning |
| --- | --- |
| `uninitialised` | No durable owner. The only thing available is the bootstrap ceremony. |
| `one_owner` / `multiple_owners` | One, or more than one, **durable owner**. A durable owner is an active, unscoped `owner` assignment with no expiry, held by a principal who is not suspended. |
| recovery `requested` / `verified` | An open recovery request (one per environment), waiting for the private-record check or for the waiting period. |
| recovery `completed` / `cancelled` | Terminal. The row is immutable and cannot be deleted. |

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

Account deletion (`handleAccountDelete` in `worker/handlers/account-data.js`) performs several independent deletes. The database
refuses the final `DELETE FROM users` for the last owner. The handler asks `accountDeletionRefusal` first, so the
last owner gets **409 `last_owner`** with nothing erased and the session intact, and an audit row (`user.delete`,
failed). An account that has ever held a role, revoked or not, gets **409 `role_records_retained`** the same way,
because `role_assignments` and `owner_bootstrap` keep a reference to the user. Whether those records may be erased or
detached is an open owner decision; until it is made, nothing is deleted. If the owner check itself cannot be read, the answer is **503 `owner_check_unavailable`**, also with
nothing erased. Two owners deleting their accounts at the same moment can both pass this check. The database then
still refuses the second one's final delete, after its other rows are gone.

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

## Recovery

For a lost key, a compromised key or an unavailable owner. Code: `requestRecovery`, `verifyRecovery`,
`cancelRecovery` and `completeRecovery` in `worker/lib/owner.js`. The handlers are in
`worker/handlers/admin/owner.js`; their routes are off by default.

**It cannot run anywhere yet.** The waiting period is missing, and migration 0080 has to be applied:

| Recorded unknown | Configuration | While unset |
| --- | --- | --- |
| Waiting period (`RECOVERY_WAITING_PERIOD`), an owner decision | `OWNER_RECOVERY_WAIT_MS`, in whole ms | Request, verify and complete answer **503 `recovery_waiting_period_unset`**. Cancel still works. |
| Request table | migration 0080, applied by hand | Every step answers **503 `recovery_store_unavailable`**. |

Steps:
1. **Request.** The beneficiary signs in with the new key and sends `{kind, subject_owner_id, record_ref, reason}`.
   - `kind` is one of `lost_key`, `compromised_key` or `unavailable_owner`.
   - `record_ref` is the opaque reference into the private record (#237). Only its sha256 digest is stored.
   - The request is refused if the environment is not bootstrapped (use the ceremony instead), if the subject is not
     an owner, if the beneficiary is already an owner, or if a request is already open.
   - One batch writes the request, the audit row `owner.recovery_request`, and one notice per active privileged
     principal. A privileged principal holds an active, unexpired assignment of any role, or the legacy flag, and
     is not suspended.
   - The notice text is fixed. It gives the environment, request id, kind, request time and earliest completion
     time, and says that the notice cannot approve anything. It never carries a wallet, a record reference, a
     grant, a nonce or a signature. Each person reads theirs at
     `GET /api/admin/owner/recovery`. Nothing sends them by email or message yet.
2. **Verify.** A principal with `recovery.execute` checks the beneficiary against the private record out of band.
   This principal is never the beneficiary or the subject. They send `{record_ref, method: "private_record_check",
   reason}`.
   - A method that names email is refused with `email_only_not_sufficient`. Any other method is refused with
     `verification_method_not_accepted`.
   - A reference whose digest differs from the request's is refused with `private_record_mismatch`.
   - Each refusal is audited.
3. **Wait.** Completion is refused with **409 `recovery_waiting`** until both of these times have passed:
   `earliest_completion_at`, fixed at request time, and the request time plus the period configured now. So a
   longer period set later also applies to requests already open.
4. **Complete.** A principal with `recovery.execute` completes the request. This principal is not the beneficiary
   (the two-person rule for `recovery.execute`) and not the subject.
   - Step-up for `recovery.execute` on `{request_id}` with `{beneficiary_id, kind, subject_owner_id}` is always
     required, whatever `STEP_UP_ENFORCE` says.
   - A request that was never verified is refused with `recovery_not_verified`. An email message alone therefore
     never completes recovery.
   - One batch grants the beneficiary a durable owner assignment. For `lost_key` and `compromised_key` it also
     revokes the subject's owner assignments, deletes their sessions and cancels their step-up grants.
     `unavailable_owner` leaves the subject's assignment in place.
5. **Cancel.** Any active owner can cancel an open request, at any time. This includes the subject: a subject who
   still holds their key can stop a recovery they did not ask for.

**Database guards** (migration 0080):
- one open request per person, and one verified request per environment, so a request nobody has verified does not
  keep out the real one (`recovery_already_open`, `recovery_already_verified`). After an owner cancels a request, the
  same person waits one waiting period before asking again (`recovery_recently_cancelled`);
- the binding columns are immutable;
- `verified` needs a verifier, a time and the accepted method;
- `completed` needs `verified`, a completer, an assignment, and a completion time no earlier than
  `earliest_completion_at`;
- the verifier and the completer are never the beneficiary or the subject;
- terminal rows cannot change and no row can be deleted.

Every write is followed by a batch guard (migration 0035), so a lost race reads back as 409
`recovery_<status>`. When a cancellation and a completion race, the request state always matches the grant.

**After a database restore,** `runRestoreGuards` re-applies a completed recovery's revocation of the subject, ends
the subject's restored sessions, and closes a request that the audit log shows as cancelled or completed. It never
re-grants the beneficiary. If revoking the subject would leave no owner, the last-owner guard refuses it. In that
case the subject's sessions are still ended and the result lists the case under `needs_owner_decision`.

The same run re-applies, from the audit log: role revocations; the newest expiry and scope of each role, when the
restored row reaches further; and, for each account, a suspension or the removal of the admin flag. It never raises
anything. An account that was reinstated after the backup stays suspended until the owner lifts it. When a step
would leave no owner or no admin, or when two scopes cannot be compared, the person's sessions end, the case goes to
`needs_owner_decision`, the result is `ok: false`, and the rest still runs.

**Audit.** The rows are `owner.recovery_request`, `_verify`, `_cancel`, `_complete` and `_restore_guard`. They hold
ids, states and times only. They are rows in `audit.js` `ACTIONS`, equal to `RECOVERY_AUDIT_ACTIONS` in `owner.js`
(`test/admin-audit.mjs` compares them). The request table's triggers (`recovery_not_ready`, `recovery_closed`,
`recovery_binding_immutable`) are audit guards: the batch aborts with nothing written and the caller gets 409. A
`recovery_closed` race reads back as the request's current status, as a lost compare-and-set does.

**Decisions left to the owner:**
- the waiting period;
- who may verify and complete when no second owner exists, because today only `owner` holds `recovery.execute`;
- break-glass: a time-boxed, audited path for the case where nobody can verify;
- whether the beneficiary must also hold an active identity link (#238) once an option is chosen.

## Not in this slice

- **Running recovery anywhere.** It needs the waiting period (owner), migration 0080 applied, and a way to send the
  notices.
- **Break-glass.** It is not built; see the owner decisions above.
- **Identity-link requirement** for "verified" owners. This needs #238; "unlink identity" becomes a guarded path
  once identity links are modelled.
- **Turning the routes on.** They are in `worker/handlers/admin/governance.js` and answer 404 until
  `ADMIN_ROLES_API_ENABLED` is `"true"`. The account-deletion check is on (`accountDeletionRefusal`).
- **Retiring the implicit flag on row creation** (`worker/lib/auth.js`, at cut-over, requested). Per the issue's
  rollout, the legacy path stays until the designated owner completes the ceremony and the rehearsal on a
  non-production environment. `threat_model.md` and `SECRETS.md` now describe the ceremony and mark the legacy path
  as retiring.
- **The rehearsal on a non-production environment.** The runbook and a dated run against fixtures are in
  `docs/rehearsals/2026-12-15-owner-lifecycle.md`.

## History

- Version 5 (2026-12-24): the request table is migration 0080; people read their notices; routes, off by default.
- Version 3 (2026-12-15): the recovery audit actions are `ACTIONS` rows, and the recovery triggers are audit guards
  (409).
- Version 2 (2026-12-15): recovery with the waiting period as a recorded unknown, the proposed request table,
  restore guards for recovery, and the rehearsal runbook.
- Version 1 (#358): bootstrap ceremony, last-owner guard, revocation.
