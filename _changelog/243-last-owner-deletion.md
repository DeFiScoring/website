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
- After a database restore, the guard applies again a suspension, a removed admin flag, and a role's earlier expiry
  or narrower scope. A role the last-owner rule keeps no longer stops the rest: it is listed for the owner, and the
  run does not report success.
- Staff roles, which are not switched on yet, work only from the account's primary wallet. Two people changing the
  same role at once: the second gets 409 `version_conflict`, and the audit log holds only the change that was made.
- Suspending an account also ends its open step-up confirmations. Deleting an account removes them.
