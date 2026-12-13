# Portfolio import and read-only analysis adapter (#229, #230, #231)

Status: **fixture-only.** Two pure modules and one golden output. There is no
D1 adapter, route, migration, page or `test/run.mjs` line. The SUITES line
and the #229 tables (`portfolios`, `portfolio_sources`, `portfolio_positions`,
`portfolio_import_runs`) are requested from session 03 on #200.

These modules build on `decimal.js`, `lookthrough.js` and `scenarios.js` from
PR #310 (which includes the closed #316). This branch carries them by merge
until #310 lands.

## `worker/lib/portfolio-import.js` (#229 file and paste source)

`parseImportFile(text, { format: "csv"|"json", limits })` →
`{ ok, rows[{ row, … }], file_sha256 }`. It refuses:
- `413 file_too_large`: bytes or rows over the limit;
- `400 invalid_format`: unknown column, no `quantity` column, unterminated quote, JSON that isn't an array.

Columns are `asset_id, chain, contract, symbol, quantity, label, as_of`.

`validateImport(rows, { source_id, holder_ref?, file_sha256, chains, resolver })`.
The resolver is read-only: `byId`, `byContract(chain, contract)` and `bySymbol(symbol) → []`.

| Case | Result |
|---|---|
| negative, exponent or non-numeric quantity; missing identifier; malformed contract or date | `400 invalid_row` with `rows[{ row, field, code }]`; **nothing imported** |
| only unsupported-chain errors | `422 unsupported_chain` |
| JSON quantity that is a number | row error `must_be_string`, because `JSON.parse` has already rounded it |
| contract does not resolve | position kept with `asset_id: null`; warning `unknown_asset` |
| symbol only, any number of matches | `needs_choice[{ row, candidates[] }]`; **never auto-resolved**, even with one match (#260; owner decision 2026-12-10) |
| two rows for the same asset | both kept, warning `duplicate_asset`, `requires_confirmation: true`; after confirmation `mergeConfirmedLots` sums exactly and lists every row |

Quantities are kept byte for byte. `exportCsv` → `parseImportFile` →
`validateImport` returns the same strings. `position_id` is
`pos_ + sha256(source_id, row, raw_ref)`, so re-importing the same file gives
the same ids and an idempotent write. Every position carries
`provenance { source_id, row, raw_ref, file_sha256 }`.

## `worker/lib/portfolio-analysis.js` (server adapter)

`analyzePortfolio(reader, { portfolio_id, as_of, price_snapshot_id, registry_version, dimensions?, max_depth?, max_price_age_ms?, scenario?, evidence? })`.

**Reader.** The reader is reached only through `readOnly()`, which allows
`getPortfolio`, `listPositions`, `getPrices` and `getGraph`. Any other method
call or assignment throws `read_only_violation`, and every result is
`structuredClone`d. A D1-backed object that also has write methods can be
passed in safely.

**Pricing** is `quantity × price` in exact decimals. A JS number price is
refused. A quote observed **after** `as_of` is not used: the position becomes
unpriced and the `price_after_as_of` uncertainty names it. A quote older than
`max_price_age_ms` (default 24h) marks the position stale.

**Look-through** is `lookThrough()` from #310, followed by a conservation check:
leg value must equal priced position value exactly, or the analysis throws.
No double count is possible past this point.

**Concentration** covers `underlying, issuer, bridge, chain` by default. Each
dimension has its own denominator that states opaque, unpriced, unknown and
unavailable.

**Scenario** is optional: `runScenario()` with subject `{ type: "portfolio" }`,
the snapshot and registry ids as inputs, and the look-through legs.
Scenario refusals (`400`, `409`, `422 insufficient_inputs`) are returned
unchanged, with no numbers.

### Output (frozen)

```
{ contract_version, analysis_id: "pfa_…", kind: "portfolio_analysis",
  inputs { portfolio_id, as_of, base_currency, price_snapshot { id, as_of },
           registry_version, max_depth, max_price_age_ms, positions_sha256, position_count },
  totals { valued, opaque, unpriced_count, unknown_count, unavailable_count, duplicate_count },
  lookthrough { lookthrough_id, legs[], edges[], guards, duplicates[] },
  concentration { [by]: { rows[], denominator, index } },
  scenario: run | null,
  provenance { [position_id]: { source_id, row?, raw_ref?, file_sha256? } },
  uncertainty [ { code, … } ] }
```

`uncertainty` codes: `unpriced_positions`, `price_after_as_of`,
`stale_prices`, `unknown_assets`, `unavailable_reads`, `opaque_value`,
`max_depth_hit`, `cycles`, `duplicates_removed`,
`scenario_range_not_available`.

The same inputs give byte-identical output and the same `analysis_id`. The
output is deeply frozen.

## Golden output

`test/fixtures/portfolio-analysis/peg-loss.golden.json` holds the one
frozen scenario output: a 5% peg loss on an invented stablecoin held directly,
through a wrapper and bridged. The hand-computed figures are:
- affected exposure 1760.2495;
- value change −88.012475;
- range −176.02495 to −35.20499 (discount 0.1 to 0.02).

It also lists one unpriced, one unknown and one failed-read position in
`uncertainty`. To regenerate it deliberately:

```
UPDATE_GOLDEN=1 node test/portfolio-adapter.mjs
```

## For session 06 (views)

The golden file is a UI-ready payload for the #229, #230 and #231 views. It
covers these states:
- partial: unpriced, unknown and unavailable rows are present;
- bridged and wrapped look-through;
- a scenario with a range;
- the disclaimer.

The fields are stable at contract version 1.0.0.
