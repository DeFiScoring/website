## Unreleased — API and migration comparison for the internal intelligence system (#1101)

- `tools/intel/code/api-surface.mjs` reads routes, auth guards, OpenAPI
  schemas and migrations from a pinned commit, without importing Worker code,
  and compares two commits. It exits 3 on a breaking change.
- Detected: removed routes, weakened or newly required auth, guards whose
  result is no longer checked, incompatible request and response schemas,
  edited or reordered migrations, and migrations that remove or tighten
  existing tables.
- Migrations replay only in an in-memory SQLite database, in a child process
  with a time limit; SQL that could reach outside it is refused.
- Internal, offline and provisional; no required check changes.
  `test/intel-api-surface.mjs`: 99 checks.
- Docs: `docs/intel/api-surface.md`.
- API comparison: a `$ref` with an escaped name, a chain, a referenced path item or a parameter described by media type was read as empty, so a breaking change in it was missed. They are now compared, and a reference that cannot be resolved is reported for review.
- Also compared now: schema keywords without a rule of their own, what stands beside a `$ref`, servers, response headers, views, dropped unique indexes, and `WITH … DELETE` or `UPDATE`, also on a table renamed on the way. Before, each of these was reported as no change.
- A path chosen by `switch`, `?:` or a lookup is listed as not read, and a guard inside a function that is never called no longer counts. Extractor version 3: stored surfaces must be made again.
- Migrations that rebuild a table and lose or move the data of an existing column, and changed column defaults, are reported. A change inside `callbacks`, or of `nullable` beside `allOf`, is still not reported.
