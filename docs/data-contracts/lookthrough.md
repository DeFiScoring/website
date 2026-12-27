# Portfolio look-through and concentration (#229 / #230)

Module: `worker/lib/lookthrough.js` (pure). Tests: `test/lookthrough.mjs`.
Contract version `1.0.0`. Money and quantities are exact decimal strings
(`worker/lib/decimal.js`).

**Status: fixture-only helpers.** The portfolio tables are migration 0041.
The `portfolio_lookthrough_runs` and `portfolio_exposures` tables are a
proposal only (see "Stored runs"). Routes are not wired. Relationship, issuer, bridge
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
A row with `lending` fields has its own key, which adds the collateral, debt and
threshold: two loans on one asset, or a loan and a plain holding of it, are
never duplicates. A loan is a duplicate only of a loan with the same figures
from another source (added 2026-12-26).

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

## Gross and net (owner decision, 2026-12-23)

A look-through leg's `value` is **net**. For a lending position that is
collateral minus debt: the position is one leg, with its `lending` fields
(`collateral_value`, `debt_value`, `liquidation_threshold`, and optionally
`reuse_of`, `reused_value`) passed through. Look-through totals and every
concentration share are therefore net and additive.

Gross exposure, debt, leverage and collateral-reuse chains are **derived**
figures. `grossNetExposure()` in `worker/lib/portfolio-measures.js` computes
them and reconciles net to the look-through valued total exactly. A leg whose
value is not collateral minus debt withholds the figure. No gross field is
added to legs, so `lookthrough_id` and contract `1.0.0` are unchanged.
The owner confirmed net for totals and concentration (#230). Showing gross
concentration as a separate view would be a new contract version.

## Read API (`worker/lib/lookthrough-read.js`, not routed)

Both reads are `/api/v1` envelopes (`read-envelope.js`): `{ data, meta,
status, links }`. `meta.coverage` holds `valued`, `opaque`, `opaque_share`,
`unpriced`, `unknown`, `unavailable` and `duplicates`.

`GET /api/v1/portfolios/{id}/lookthrough?as_of=&depth=` (depth 1–8, default 4)
returns `data { portfolio_id, lookthrough_id, depth, nodes[], edges[], legs[],
guards, duplicates, totals, inputs {registry_version, price_snapshot_id},
flags[] }`. A loan is one leg, never split. That leg also has `lending
{collateral_value, debt_value}`; other legs do not have the key.

- Node types are `position`, `asset`, `issuer`, `bridge`, `custodian` and
  `opaque`. Position nodes are labelled with their id only.
- Edge relations are `holds`, the graph relations, `via_bridge`, `issued_by`,
  `custodied_by`, `opaque_remainder` and `unresolved`. Each edge has `from`,
  `to`, `relation`, `share`, `as_of`, `source` and `status`.

`GET /api/v1/portfolios/{id}/concentration?by=&as_of=` (by defaults to
`underlying`) returns `rows[] {key, label, value, share_of_valued, positions,
paths, metric_id}`, `denominator {valued, opaque, unpriced, unknown,
unavailable, duplicates, opaque_share}`, and `index {name, value, formula,
formula_url, excluded_share, metric_id} | null`.

- **Metric ids (#227):** `portfolio.concentration.<by>.share.<key>` per row
  (key may be `opaque`, `unknown` or `not_bridged`), and
  `portfolio.concentration.<by>.hhi` for the index.
- **Bridge unknown:** a leg with a `bridged_from` step that has no bridge id
  is keyed `unknown` ("Bridge unknown") in the bridge view, never
  `not_bridged`.

**Status and flags.** `status` is one of the following:

- `empty`: no legs. No rows and no index, ever.
- `unavailable`: nothing was read, or `result: null` (not computed).
- `partial`: any of `opaque_present`, `depth_limit_hit`, `cycle_detected`,
  `relationships_unavailable`, `unpriced_present`, `unknown_present` or
  `unavailable_present`.
- `stale`: `stale_relationships` only. A relationship counts as stale when its
  status is `stale`, or when its `as_of` is more than 90 days before the
  read's as-of.
- `populated`: none of the above.

`flags[]` also carries `all_direct`, `issuer_unknown`, `bridge_unknown`,
`custodian_unknown` and `historical`. A past `as_of` that was asked for
explicitly sets `historical`. A future one is clamped to now.

Errors: `400 invalid_parameter` (field `depth` or `by`), `400 invalid_as_of`,
and `404 not_found` for a portfolio that is missing or belongs to someone else.

## Stored runs (migration 0066)

`migrations/0066_portfolio_risk_runs.sql` defines `portfolio_lookthrough_runs`
(one row per portfolio, `lookthrough_id`, `as_of`, currency and relationship
graph) and `portfolio_exposures` (one row per leg). The routes are in
[portfolio-risk-v1.md](portfolio-risk-v1.md). `D1PortfolioStore` methods:

- `saveLookthroughRun(user, portfolio, {rows, graph, price_snapshot_id, as_of,
  currency, max_depth})` computes and stores the run. The run id is derived, so saving
  again writes nothing.
- `loadLookthroughRun` returns the stored legs in `lookThrough()` shape.
- `latestLookthroughRun(…, {as_of})` returns the latest run at or before
  `as_of`, for historical reads.
- `listLookthroughRuns(…, {limit, after})` lists the stored runs without figures,
  newest `as_of` first.
- A relationship dated after the run's `as_of` is not followed
  (`graphKnownBy`): its share is opaque, on save and on recompute.
- `recomputeLookthroughRun` recomputes from the stored inputs and relationships
  and reports `identical`. Pass `graph` to compare with a registry instead.

Rules:

- Stored inputs keep only the fields `lookThrough()` reads. Holder references
  are hashed. Raw references and labels are not stored.
- Deleting a portfolio or its user removes its runs and exposures.

Tests: `test/lookthrough-read.mjs`.
