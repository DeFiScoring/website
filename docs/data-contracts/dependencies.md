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
