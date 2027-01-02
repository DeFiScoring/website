## Unreleased — Chain reader for ratings, off by default (#212, #115)

Nothing changes for users: no variable is set, so every answer keeps its bytes.
No migration, binding or `wrangler.jsonc` change.

- A runtime chain reader puts the provider registry, the routing revision, the
  egress limits and the HTTPS endpoint adapter behind three variables:
  `CHAIN_READER_MODE` (`off`, `shadow`, `on`), `CHAIN_READER_FAMILIES` and
  `CHAIN_READER_CHAINS`. Absent, unknown or not permitted means off.
- `GET /api/defi` can read lending positions and health factors through it on
  Ethereum, Optimism, Arbitrum, Base and Polygon. In shadow the present answer
  is returned and the routed one is only compared, within one time limit. In
  `on`, a failure gives the present answer, and each chain says which source
  answered in `source` and `unverified_source`.
- A value read through it is never stored in the shared cache, so wallet scores
  and alerts keep their inputs, and switching it off takes effect at once. An
  owner's node counts as one by where it runs. A shadow request compares a random
  sample of the reads; the contract gives the measured cost of each mode.
- A proposed record lists which sources each rating family may use on each
  chain. The owner has not approved it, and until then `on` runs as shadow.
- No production endpoint is routable yet: that needs recorded chain identities,
  verified endpoints and a published routing revision (#214).
- A node that refuses a read with the error "limit exceeded" (`-32005`) no longer ends the read: the next node is asked. For a log query the error still means that the range is too long.
- The request limits of an endpoint's registry row now also hold for the managed providers, not only for nodes. The endpoint's status names each limit, and the ones nobody set.
- A daily ceiling is prepared: a spent one, or one that cannot be counted, sends the read to the next source. It cannot be set yet; the field and the shared counter need a migration.
- A node limited to one request at a time could never be identified. It can now.
- A source that hangs no longer blocks its limit for the readers after it: the request ends with its time limit, nothing more is sent after that, and a forgotten slot ends by itself after 30 seconds.
- An endpoint that is revoked while one of its answers is awaited stays revoked, and the read under way is refused.
