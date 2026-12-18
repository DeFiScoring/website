# Portfolio look-through and concentration (#229 / #230)

Module: `worker/lib/lookthrough.js` (pure). Tests: `test/lookthrough.mjs`.
Contract version `1.0.0`. Money and quantities are exact decimal strings
(`worker/lib/decimal.js`).

**Status: fixture-only helpers.** The `portfolios*` and
`portfolio_lookthrough_runs` tables, handlers, routes, CSV/JSON import parsing,
refresh jobs and UI are not part of this slice. Relationship, issuer, bridge
and loop rules belong to #110 and #113. The graph here is a fixture of the
shape those issues will supply.

## Positions (#229)

`normalizePosition(row)` returns `{ position_id, source_id, holder_ref, chain,
asset_id, quantity, value, status, price_as_of }`.

| Status | When | Value |
|---|---|---|
| `observed` | priced read | decimal |
| `stale` | priced, price past budget | decimal |
| `observed_zero` | quantity `0` | `"0"` |
| `unpriced` | asset known, no price | `null` |
| `unknown_asset` | no canonical `asset_id` | `null` |
| `unavailable` | the read failed | `null` (quantity `null`: never a zero) |

The function refuses (`TypeError`, which becomes `400 invalid_row`): a
non-canonical `asset_id` (a ticker), a negative or non-decimal quantity, and a
float value. Quantities are kept as given, exactly.

**Duplicates.** The same holding reported by two sources (key:
`holder_ref | chain | asset_id`) is counted once. An EVM `holder_ref`
(`0x` + 40 hex) is compared in lowercase, so a checksummed and a lowercase
spelling of one wallet are one holder (added 2026-12-16). The chain stays in the
key: one address on two networks is two holders. The best-status observation
is kept (`observed` < `stale` < `observed_zero` < `unpriced` < `unknown_asset`
< `unavailable`), with ties going to the lowest `position_id`. The others are
reported in `duplicates[] { position_id, source_id, duplicate_of }`.

## Look-through (#230)

`lookThrough(rows, graph, { maxDepth = 4, inputs })`. The graph is
`{ [asset_id]: { relation, to: [{ asset_id, share, as_of, source, status,
bridge_id? }], issuer_id, custodian_id, class, label } }`. Relations are
`wraps`, `receipt_for`, `bridged_from` and `lp_of`.

- Each valued position is split along its edges as `value × share`. Whatever
  share is not followed (an edge that isn't `observed`, a cycle, or shares
  summing below 1) stays as one **opaque** leg carrying the exact remainder.
  Shares above 1 are refused.
- **Conservation:** for every position, its legs sum exactly to its value. The
  test compares the look-through total, the positions total and the
  concentration rows total exactly.
- **Guards:** `max_depth_hit` (the remaining value becomes opaque, with
  `reason: "max_depth"`) and `cycles[]` (broken and flagged; the value becomes
  opaque).
- Lending positions are kept whole as one leg, with `lending` and
  `oracle_feeds` passed through, so their fields are never split or repeated.
- Each leg is `{ position_id, source_id, chain, path[], underlying_id, direct,
  value, status, bridges[], lineage[] {from, to, relation, share, as_of,
  source} }`. This is the input shape of the #231 scenario engine.
- `lookthrough_id` is `lkt_` followed by the first 32 hex characters of
  SHA-256 over the legs, edges, guards, duplicates, `inputs
  {registry_version, price_snapshot_id}` and the depth. Input order does not
  change it.

## Concentration

`concentration(result, by, graph)` takes `by` as one of `underlying`,
`issuer`, `bridge`, `custodian`, `chain` or `class`.

- `rows[] { key, label, value, share_of_valued, positions, paths[] }`. Opaque
  value is its own `opaque` row. A leg whose attribute isn't known goes in
  `unknown`. In the bridge view, legs not bridged go in `not_bridged`.
- `denominator { valued (including opaque), opaque, unpriced, unknown,
  unavailable, duplicates }`. Rows always sum to `valued`.
- `index`: an HHI computed as the sum of squared shares over identified rows,
  with `formula` and `excluded_share` (opaque plus unknown). It is `null` for
  the bridge view and for an empty portfolio.
- An empty portfolio gives no rows. No demo holdings are ever substituted.

## Privacy

Results carry canonical ids, position ids and source ids only. `raw_ref`,
`holder_ref` and `label` are used for status and dedupe and are never copied
into a result. A test asserts that the fixture address, holder references and
label never appear in any output.
