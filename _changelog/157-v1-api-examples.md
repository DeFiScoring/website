## Unreleased — `/api/v1` examples in api.md, replayed against the router (#157, #166)

No route, handler, migration or flag changes.

- `api.md` gains §9. It documents the public `/api/v1` reads (directory,
  resolve, excluded queue, entities, change feed, corrections, rankings,
  snapshots, capitalization, history and coverage) and the corrections
  intake. Each route has a request and its response. The section also
  describes the envelope, typed errors, `as_of`/`known_at`, pagination,
  caching, and the rule that unknown values are `null` with a reason, never
  `0`. Counts are of catalogued subjects, not of the whole market.
- `test/api-contract.mjs` replays every `/api/v1` example through the real
  router, on a synthetic registry rebuilt for each request and at a fixed
  clock. On top of the existing shape checks, it requires:
  - exact values for the fields an integrator branches on;
  - strict nulls;
  - the v1 envelope;
  - an example for every `V1_ROUTES` row;
  - the cache headers the page promises.

  A request example may now carry a body, and a `// 503 — storage
  unavailable` example is replayed against unreadable storage.
- New `test/lib/v1-world.mjs`: the synthetic world from `test/v1-payloads.mjs`,
  moved into a module so it can be shared.
