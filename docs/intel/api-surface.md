# Routes, auth boundaries, schemas and migrations (INT-033, #1101)

**Status: provisional.** Session `DFS-20261219-INT-S11`. Built on INT-031 ([repo-index.md](./repo-index.md)) and INT-032 ([code-graph.md](./code-graph.md)).

| | |
|---|---|
| Code | `tools/intel/code/api-surface.mjs`, `tools/intel/code/sql.mjs` |
| Policy (contract) | `tools/intel/contracts/api-surface-policy.v1.json`: where to look, guard functions and their strength |
| Output | `intel.api-surface.v1` for one commit; `intel.api-surface-diff.v1` for two |
| Test | `test/intel-api-surface.mjs` |

Worker code is read as text from the pinned commit and never imported. Nothing contacts production, D1 or a deployed Worker: the result describes **source at a commit**, not what is deployed or applied.

## Use

```bash
node tools/intel/code/api-surface.mjs --rev origin/main --out ../intel-out/surface.json
```

```bash
node tools/intel/code/api-surface.mjs --base origin/main --head HEAD
```

Exit codes: 0 extracted, or no breaking change; 1 refused; 2 usage; 3 at least one breaking change. This is not a required check and changes no CI gate. `scripts/contract-index.mjs` and `test/migrations-order.mjs` stay authoritative for merging.

## What is extracted

**Routes.** Two sources: literal registries (`const …ROUTES = [{ method, path, handler }]`) and the conditions of the dispatcher files named in the policy (`url.pathname === …`, `startsWith`, `endsWith`, simple anchored regular expressions, `request.method`, combined with `&&`, `||` and nesting). A prefix is written `/api/keys/*`. Other conditions a route depends on are kept as text in `when`. Path conditions that cannot be read are listed in `unread_conditions`, other files that test the path in `unread_files`, and files the index excluded in `excluded_sources`.

**Auth boundary.** For each route, the guard calls found in its block, its handler and the functions they call, up to three calls deep, through the #1100 graph. Each guard records where it is, the call path, whether its result leads to a `return` or `throw` (`checked`), and whether it runs only on some paths (`conditional`).

| Level | Meaning |
|---|---|
| `none-found` | No known guard was found. **This does not mean the route is public**: the guard may be a function the policy does not list |
| `conditional` | Guards on some paths only |
| `optional` | A session is read but not required |
| `session`, `api-key`, `signature` | Signed-in user; customer key; webhook signature |
| `staff` | Staff permission check |
| `admin`, `operator-token` | Legacy admin flag; `ADMIN_TOKEN` |

**Schemas.** OpenAPI 3 JSON documents named in the policy.

**Migrations.** For each directory: files in order, digest, statements that alter, drop, delete or rewrite, ordering problems, and the schema left by replaying all files. The replay uses an in-memory SQLite database in a child process with an empty environment, a memory limit and a 20-second limit. `ATTACH`, `VACUUM`, extension loading, other pragmas, transactions, virtual tables and recursive queries are refused before anything runs.

## Comparison

`breaking` stops an existing API client, or the Worker revision still running while a migration is applied. `review` depends on data or intent. `info` is compatible. Every migration file present in the base revision counts as applied. Changes that lower protection also carry `security: true`.

| Area | Breaking | Review | Info |
|---|---|---|---|
| Routes | `route-removed`, `auth-required`, `auth-weakened`, `auth-result-unchecked` | `auth-changed`, `guard-removed`, `guard-now-conditional`, `route-added-without-guard`, `condition-not-read`, `source-not-indexed` | `route-added`, `route-parameter-renamed`, `handler-changed` |
| Operations | `operation-removed`, `parameter-required`, `request-body-required`, `media-type-removed`, `response-removed` (2xx), `security-scheme-changed`, `server-removed`, `response-header-removed`, `schema-document-removed`, `schema-document-unreadable` | `parameter-removed`, `response-removed` (others) | `operation-added`, `parameter-added`, `response-added`, `server-added`, `response-header-added`, `schema-document-added` |
| Values | `type-changed`, `enum-changed`, `response-property-removed`, `response-property-optional`, `request-property-required`; `request-property-removed`, `additional-properties-changed` (closed request); `bound-changed` (tighter request) | `schema-changed`, `reference-unresolved` and the other cases of the last three | `property-added` |
| Migration files | `applied-migration-edited`, `applied-migration-removed`, `applied-migration-renamed`, `migrations-removed`, `migration-inserted-below-head`, `duplicate-slot`, `slot-gap`, `bad-name`, `migration-fails`, `migration-refused`, `migration-not-indexed` | | |
| Migration effect | `table-removed`, `column-removed`, `column-type-changed`, `column-now-not-null`, `column-default-removed`, `column-added-required`, `add-column-not-null-without-default`, `primary-key-changed`, `existing-rows-deleted`, `existing-column-data-dropped` (dropped and added again), `existing-column-data-moved` (renamed away and added again), `view-removed` | `existing-rows-rewritten`, `column-default-changed`, `existing-table-rebuilt`, `unique-index-on-existing-table`, `unique-constraint-added`, `foreign-key-added`, `table-definition-changed`, `trigger-on-existing-table`, `trigger-changed`, `trigger-removed`, `unique-constraint-removed`, `view-changed` | `column-added`, `table-added` |

Request and response schemas are compared in opposite directions: a request may accept more, a response may promise more. A `$ref` is followed through chains and escaped names. One that leaves the document, points nowhere or loops is reported as `reference-unresolved`, and the part it stands for is not compared. What stands beside a `$ref` is compared too. A schema keyword without a rule of its own is reported as `schema-changed` when it differs, unknown ones included; titles, descriptions, examples and `x-` extensions are not. A table renamed on the way counts as the same table. Surfaces made by different extractor versions or policies are refused, not compared.

## Results on this repository

At `f5479804`: 135 routes, one OpenAPI document (3 operations), 54 files in `migrations/` (141 tables) and 3 in `tools/intel/infra/migrations/` (14 tables). Both sets replay. Slot 0044 is missing from `migrations/`; `docs/contract-index.json` reserves it for `0044_compute_runs.sql`. When that file lands it will be reported as `migration-inserted-below-head`, because later slots already exist.

From `db704821` (before 2026-12-10) to `1baa42c4`, the comparison reports, among others, 0018–0022 inserted below 0023, 0017 edited, and admin routes moving from `requireAdmin` to `requirePermission`. That last group is an intended change of role model: the tool reports the lower rank, and a reviewer decides.

## Tests

```bash
node --import ./test/lib/net-guard.mjs test/intel-api-surface.mjs
```

Each breaking API change and incompatible migration above has a synthetic base and head whose expected findings are written by hand. Adversarial cases: a guard left only in a comment, moved into a branch, or called without using its result; SQL that tries to leave the database or never ends; excluded files; edited surfaces. Against this repository, the statically read `V1_ROUTES` equals the imported one, and every `/api/admin/` route has an unconditional guard.

The suite is in the `deferred` lane of `test/manifest.json` until its runner line is added (requested on #200).

## Limitations

- **Static and approximate.** An early `return` above a guard is not noticed, nor is a check such as `if (false && …)`. `checked` means the result appears in a condition that returns or throws, not that the condition is right. A clean result is not a security review.
- A path used outside an `if` (a `switch`, `?:` or a lookup) is not read as a route. It is listed in `unread_conditions`, and a new one is reported as `condition-not-read`.
- A guard inside a local function counts where that function is called; whether the caller uses the result is not checked.
- Dispatchers that compare a sliced path (`path === "/x"` after `slice`) are not read; their routes appear only through a registry or as a prefix.
- Request and response bodies of routes without an OpenAPI document are not known, so their shape changes are not detected.
- A change inside an OpenAPI `callbacks` object, or of `nullable` beside `allOf`, is not reported.
- Migrations replay on an empty database. Data-dependent failures (duplicates under a new unique index, for example) are `review`; `test/migrations-order.mjs` covers populated upgrades.
- SQLite through Node is close to D1, not identical.
- Not independently reviewed yet.
