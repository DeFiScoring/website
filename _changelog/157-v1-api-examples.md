## Unreleased — `/api/v1` examples in api.md, replayed against the router (#157, #166)

No route, migration or flag changes.

- The corrections receipt is no longer cacheable. The answer to
  `POST /api/v1/corrections` (the `202` receipt, which names one reporter's
  `request_id`, and every refusal) and every `429` are now
  `cache-control: no-store`. Before, they were `public, max-age=60`.
- A null `fully_diluted_valuation` in the capitalization detail now names
  its reason. It is `not-recorded` when no FDV row is on record, and
  `licence` when the row is withheld. The pinned payloads are re-pinned:
  three capitalization files and the intake receipt.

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
