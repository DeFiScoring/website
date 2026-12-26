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
- A proposed record lists which sources each rating family may use on each
  chain. The owner has not approved it, and until then `on` runs as shadow.
- No production endpoint is routable yet: that needs recorded chain identities,
  verified endpoints and a published routing revision (#214).
