## Unreleased — API keys follow account suspension (#127)

- An API key whose account is suspended, or whose account no longer exists,
  is refused with `401 account_unavailable` on `/api/wallet-score` and is not
  metered. Keys are not revoked: lifting the suspension restores them.
- `test/api-keys.mjs` drives the suspension through the admin route and adds
  the orphaned-key case.
