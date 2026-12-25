## Unreleased — The last owner's account cannot be half deleted (#243)

- `POST /api/account/delete` now checks for the last owner before it erases
  anything. It answers 409 `last_owner`, keeps the session, and records the
  refusal. Before, the database refused only the final step, after the
  owner's alerts, sessions and linked wallets were already gone.
- An account that has ever held an administrator role is refused the same way,
  with 409 `role_records_retained`. Before, it lost its sign-in methods while
  the account row stayed, so it could not sign in to retry.
- If the owner check cannot be read, it answers 503 and erases nothing.
- Deletion now uses one complete list of tables (#255). If the linked wallets
  cannot be read it answers 503 and erases nothing. Before, it carried on and
  left the wallet-keyed rows behind.

**Owner recovery has its table; it still cannot run.**

- migration 0080 adds recovery requests and the notices to staff. It changes nobody's access. Recovery still answers 503 until the owner sets its waiting period.
- Staff can read the recovery notices addressed to them (`GET /api/admin/owner/recovery`, off by default with the other role routes). Nothing is sent by email or message yet.
- Deleting an account that is named in a recovery request is refused before anything is erased, as it already is for anyone who has held a role. An account's own notices are deleted with it.
- A recovery request that nobody has verified no longer keeps out another person's request. After an owner cancels one, the same person can ask again only after the waiting period.
- After a database restore, the guard applies again a suspension, a removed admin flag, and a role's earlier expiry
  or narrower scope. A role the last-owner rule keeps no longer stops the rest: it is listed for the owner, and the
  run does not report success.
- Staff roles, which are not switched on yet, work only from the account's primary wallet. Two people changing the
  same role at once: the second gets 409 `version_conflict`, and the audit log holds only the change that was made.
- Suspending an account also ends its open step-up confirmations. Deleting an account removes them.
