# Dependencies contract (#517)

Contract version **1.0.0**. Library: `worker/lib/dependency-graph.js` (pure: it touches no D1, no network and no clock). Tests: `test/dependency-graph.mjs`.
Proposed table: `test/fixtures/dependency-graph/proposed-registry-dependency-edges.sql`. This is a **proposal**: S03 allocates the migration slot, S07 owns the registry schema, and no production D1 has run it.

**Status:** fixture-only. The library is not yet wired to routes or to stored registry rows in production.

## Two edge families, one view

| Family | Rows | Kinds |
|---|---|---|
| representation | `registry_relationships` (0018, unchanged) | issued_by, underlying_of, wraps, bridged_from, receipt_of, migrated_to, redenominated_to, merged_into, split_into, custodied_by |
| dependency | `registry_dependency_edges` (proposed side table) | priced_by, collateralised_by, governed_by, settles_on, depends_on |

The dependency kinds live in a side table, so 0018's `kind` CHECK and its existing rows stay as they are.
An edge always points from the subject that relies to what it relies on.

| Kind | From | To | Meaning |
|---|---|---|---|
| priced_by | ast, dep | dep, ent | The subject's price or valuation is read from the target: an oracle feed deployment, or its provider. |
| collateralised_by | ast, dep | ast | The subject is backed by the target asset. |
| governed_by | ast, dep, prt | ent, dep | The target can change the subject's rules or code. |
| settles_on | ast, dep | col | The subject settles on the target chain. |
| depends_on | ast, dep, prt | any | A typed operational dependency. `dependency_type` is one of bridge, custodian, sequencer, upstream_protocol, issuer, oracle (the `common-dimensions.js` vocabulary). |

Oracle providers and governance bodies are `ent_` entities. Adding entity kinds such as `oracle_provider` and `governance_body` to `registry_entities` is S07's decision. This contract only proposes it.

## Edge fields

- Every edge needs `source_ref`, `observed_at`, `recorded_at`, `recorded_by` and a non-empty `evidence_locator`. `evidence_hash` is optional and must be 64 hex characters.
- `state` is current, closed or disputed. An edge is closed exactly when `valid_to` is set. Rows are closed, never deleted.
- `basis` is observed, source_declared or steward_reviewed. An edge with `inferred: true` is never stored as `observed`; both the library and the table refuse it.
- `criticality` is required, substitutable or unknown. Any value other than unknown needs a `criticality_reason`.
- `confidence` is high, medium, low or unknown. An unstated criticality or confidence reads as `unknown`; there is no default rating.
- `exposure` is optional: `{ amount, unit, source_ref, as_of }`. `amount` is an exact decimal string and must carry its own source and time.
- `review_due_at` is optional. In the view, `review` is `due` once that time has passed.

## As-of view

`graphAsOf({ relationships, dependencies }, t)` takes `t` in unix ms and returns:

```
{ contract_version, as_of, version: "dgv_<32 hex>", state: complete | partial | empty,
  nodes[{ id, type }], edges[...], quality{ [kind]: { current, closed, disputed, no_exposure, review_due } },
  refused[{ id, problems[] }] }
```

- The view holds the edges valid at `t`: `valid_from ≤ t`, and `valid_to` is null or later than `t`. Closed and disputed edges valid at `t` are returned with their state, never dropped.
- A dependency row that fails validation goes to `refused` and is left out of `edges`. The view's state is then `partial`.
- Edges are in canonical order (kind, from, to, valid_from). `version` hashes `as_of`, the edges and the refused list, so the order of the input rows does not change it.
- The view is structural and carries no score, probability or severity. The test fails if any of those keys appears.
- A non-integer `as_of` returns `400 invalid_request`.

## Feeds into existing engines

- `toLookthroughGraph(view)` produces the graph that `worker/lib/lookthrough.js` reads. It follows current edges only.
  - wraps, receipt_of and bridged_from look through to the target. `receipt_of` becomes lookthrough's `receipt_for`.
  - A single current edge carries share "1". Two or more from one asset have no stated split: they are emitted as `unavailable`, so their value stays opaque instead of being guessed.
  - issued_by becomes `issuer_id`, and custodied_by becomes `custodian_id`.
  - `depends_on(bridge)` on a bridged asset becomes the edge's `bridge_id`.
- `feedsByAsset(view)` and `withStoredFeeds(positions, view)` set `oracle_feeds` from current `priced_by → dep_` edges. They replace any feeds the caller typed, so the oracle-interruption scenario (#231/#521) reaches positions through stored edges.
- `edgeFromRow(row)` maps a stored row into the library's shape.

## Not in this slice

- Routes, the bounded neighbourhood and path queries, and the table-first view (#518).
- Ingest jobs.
- Steward review UI.
- The entity-kind additions (S07).

## Queries (#518)

Library: `worker/lib/dependency-view.js` (dependency view contract **1.0.0**, pure). Tests: `test/dependency-view.mjs`. Explorer: `/research/dependencies/` (`assets/js/dependency-explorer.js`, `test/dependency-explorer.mjs`, `test/dependency-explorer-a11y.cjs`).

**Status: fixture-only.** The routes below are **proposals**. S03 wires routes, S07 owns `read-api-v1.md`, and #157 owns path conventions. Neither route exists yet.

```
GET /api/v1/subjects/{type}/{id}/dependencies?direction=down|up|both&depth=1..4&as_of=YYYY-MM-DD[THH:MM:SSZ]&kinds=a,b
GET /api/v1/dependencies/shared?subjects=id,id[,…]&as_of=…        (2 to 20 subjects)
GET /api/v1/dependencies/paths?from=id&to=id&as_of=…             (proposed; library: dependencyPaths)
```

`answerDependencies` and `answerShared` turn a query into `{ http, body }`, where `body` is the v1 read envelope (`worker/lib/read-envelope.js`: `{ data, meta, status, links }`). `data` is the subject, shared or error answer below. The handler only loads the rows and calls `graphAsOf`. The browser reaches both routes through `assets/js/api-client.js` (accessors `dependencies` and `sharedDependencies`). Both are **PENDING** there until S03 serves them.

| HTTP | Envelope | When |
|---|---|---|
| 200 | status `populated`, `partial`, `empty` or `stale` | An answer. `stale` only when the caller's `freshness.js` verdict says stale. |
| 400 | `invalid_parameter`, `invalid_as_of` or `invalid_id` | The message names the field (and the maximum): a bad direction, a depth outside 1..4, a bad `as_of`, an unknown kind, or 2..20 subjects not given. |
| 404 | `not_found` | The subject or a shared member is unknown. The message starts with `subject_unknown`. |
| 503 | `registry_unavailable` | The view could not be built. |

`as_of` follows the read API's `parseAsOf`: ISO-8601 or unix ms. A time after now is read as now, and `data.as_of_clamped` is true.

### Reading direction

Every followed edge reads as *holder relies on target*:
- All five dependency kinds, plus `wraps`, `receipt_of`, `bridged_from`, `issued_by` and `custodied_by`, are read from → to.
- `underlying_of` is read in reverse, as lookthrough already reads it.
- Lineage kinds (`migrated_to`, `redenominated_to`, `merged_into`, `split_into`) are history, not reliance, so they are not followed.
- `down` returns what the subject relies on, directly and indirectly. `up` returns its dependents. `both` returns the two, tagged.

Every edge in the view was in force at `as_of`. So an edge closed after `as_of` is followed for a historical question.

### Subject response

```
{ contract_version, view_version, as_of, subject{id,type}, direction, depth{requested,max},
  state: computed | none_recorded | partial | subject_unknown | unavailable, partial_reasons?[],
  historical, freshness{ recorded_at, stale } | null, guards{ depth_limit_hit, cycles[[id…]], steps, max_steps, step_limit_hit },
  edges[{ key, kind, family, holder, target, read_reversed, direction, hop, closes_cycle, dependency_type, state,
          basis, inferred, criticality, criticality_reason, confidence, exposure, review, source, evidence_locator,
          as_of, valid_from, valid_to }],
  nodes[{ id, type, direction, hop }], indicators, copy{ recorded, indicators } }
```

- `partial_reasons` can include `disputed_edges`, `edges_past_review`, `rows_refused_by_the_view` and `step_limit_hit`.
- **Guards:**
  - Depth is capped at lookthrough's `DEFAULT_MAX_DEPTH` (4).
  - An edge back to a node on the current path is returned once, with `closes_cycle: true`, and the walk does not follow it. The cycle is listed in `guards.cycles`.
  - Each edge examined is one step. A request stops at `MAX_STEPS` (2000).
  - Paths stop at `MAX_PATHS` (20) per answer.
- **Schema:** `checkDependencyResponse` fails a response in any of these cases:
  - an edge without `source` or `as_of`;
  - a path naming an edge that the response does not return;
  - any `score`, `rating`, `probability`, `severity`, `loss` or centrality key.
- **Indicators are counts and sums only:**
  - `direct_dependencies`;
  - `direct_dependents`;
  - `dependent_value`: the sum of the dependents' published capitalization (#165), naming the members it is missing. It is null, never 0, when none is published, and null with `mixed_units` when units differ;
  - `sole_of_kind`: whether a direct dependency is the only recorded one of its kind.

  Ranking indexes over the whole graph (PageRank, betweenness) are out of scope until a validation report links them to recorded events.
- **Fixed copy:** "Dependencies recorded as of {date}. Absence of an edge means none is recorded, not that none exists."

### Shared and paths

- `sharedDependencies(view, subjects)` returns each dependency reached by two or more members, once. Each comes with its members and their paths (`{ nodes[], edges[] }`, where edges are keys into `edges`). Results are ordered by member count, then id. The order of the subjects does not change the answer.
- `dependencyPaths(view, from, to)` returns `paths_down` (from relies on to) and `paths_up` (to relies on from). Both are simple paths, shortest first.
