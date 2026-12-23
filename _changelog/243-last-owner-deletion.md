## Unreleased — The last owner's account cannot be half deleted (#243)

- `POST /api/account/delete` now checks for the last owner before it erases
  anything. It answers 409 `last_owner`, keeps the session, and records the
  refusal. Before, the database refused only the final step, after the
  owner's alerts, sessions and linked wallets were already gone.
- If the owner check cannot be read, it answers 503 and erases nothing.
