## Unreleased — API keys follow account suspension (#127)

- An API key whose account is suspended, or whose account no longer exists,
  is refused with `401 account_unavailable` on `/api/wallet-score` and is not
  metered. Keys are not revoked: lifting the suspension restores them.
- `test/api-keys.mjs` drives the suspension through the admin route and adds
  the orphaned-key case.

- `POST /api/account/retention/run` is removed and answers 404. It pruned data
  on a shared token, with no record of who asked. The daily prune is unchanged,
  and `POST /api/admin/retention/run` is the audited manual trigger.
