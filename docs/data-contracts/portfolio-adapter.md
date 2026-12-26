# Portfolio import and read-only analysis adapter (#229, #230, #231)

Status: **built, off by default.** The import and the look-through are served by
the routes of [portfolio-v1.md](portfolio-v1.md) and
[portfolio-risk-v1.md](portfolio-risk-v1.md), which answer only when
`PORTFOLIO_API_ENABLED` and `PORTFOLIO_RISK_API_ENABLED` are `"true"`. The page is
`/research/portfolio/import/`. The tables are in `migrations/0041_portfolios.sql`,
and the suites run in `npm test`.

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
| negative, exponent or non-numeric quantity; a comma in the quantity (`has_comma` on `quantity`, also when it split the CSV cell in two); missing identifier; malformed contract or date | `400 invalid_row` with `rows[{ row, field, code }]`; **nothing imported** |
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
  totals { valued | null, valued_status?, valued_reason?, opaque, unpriced_count, unknown_count,
           unavailable_count, duplicate_count },
  lookthrough { lookthrough_id, legs[], edges[], guards, duplicates[] },
  concentration { [by]: { rows[], denominator, index } },
  scenario: run | null,
  provenance { [position_id]: { source_id, row?, raw_ref?, file_sha256? } },
  uncertainty [ { code, … } ] }
```

`uncertainty` codes: `unpriced_positions`, `price_after_as_of`,
`stale_prices`, `unknown_assets`, `unavailable_reads`, `opaque_value`,
`max_depth_hit`, `cycles`, `duplicates_removed`,
`scenario_range_not_available`, `relationship_after_as_of`,
`base_currency_not_converted`.

The same inputs give byte-identical output and the same `analysis_id`. The
output is deeply frozen.

**A failed read is never a zero total (contract 1.1.0).** When every stored
position is a failed read, `totals.valued` is `null`, with
`valued_status: "unavailable"` and a `valued_reason`. `"0"` is reserved for
holdings that were read. With at least one successful read, `valued` is the
subtotal of what was read and priced, and `unavailable_count` says how much is
missing. The page shows "No subtotal" with the reason, never $0.

**Currency (contract 1.2.0).** Every amount is in the currency of the price
snapshot (`currency`, `USD` when it states none), and `inputs.base_currency`
names that currency. Before 1.2.0 it named the portfolio's own setting, so USD
totals of a EUR portfolio were shown as EUR. When the two differ,
`inputs.requested_currency` holds the setting, and `converted` holds
`{ currency, valued, opaque, fx }`. The caller supplies the rate as
`fx: { pair: "USD/EUR", rate, as_of, source, version? }`. It must be a positive
decimal string dated at or before `as_of` and within `max_price_age_ms`.
Otherwise `converted.valued` is `null` with a `reason`. The product is exact and
not rounded. Shares do not depend on the currency.

**Relationship cutoff (contract 1.2.0).** A relationship dated after `as_of` was
not known then. It is not followed, so its share is opaque, and
`relationship_after_as_of` lists it. One dated exactly at `as_of` is used.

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

The fields are stable at contract version 1.2.0. Since 1.0.0, `valued` can be
null, and `converted` and `requested_currency` appear when the portfolio is kept
in another currency. Older payloads still render.

## D1 persistence: `worker/lib/portfolio-store-d1.js` (#229)

Status: **used by the portfolio routes above.** The tables are migration `migrations/0041_portfolios.sql`. Session 03 allocated the slot on #200 and moved the proposal there; only its header comment changed. They exist in production once the owner runs `npm run migrate:remote`.

Tables (all `ON DELETE CASCADE` from `users`):

| table | holds |
|---|---|
| `portfolios` | owner, name, base currency |
| `portfolio_sources` | `address` (watch-only, lowercased), `wallet_ref` or `file` |
| `portfolio_import_runs` | one per preview: `preview` → `confirmed` or `discarded`, file sha256, the preview and the confirm result |
| `portfolio_positions` | confirmed rows only; quantity is an exact decimal `TEXT` |

Every method takes the caller's `userId`. A row owned by someone else gives
the same 404 as a missing one.

Import is two steps:

1. `previewImport(userId, sourceId, {text, format, resolver, chains})`
   stores a `preview` run. It **writes no position**. An invalid file gives
   400 `invalid_row` and stores nothing.
2. `confirmImport(userId, runId, {choices})`:
   - Every ticker-only row needs a choice: one of its candidates' `asset_id`,
     or `null` to skip it. Otherwise it returns 422 `choices_incomplete`,
     with `choice_required` or `invalid_choice` for each row.
   - Lots of the same asset are merged with an exact sum
     (`mergeConfirmedLots`).
   - The run update, the removal of that source's earlier rows and the
     inserts run in one batch. Every insert and delete is guarded on the run
     holding this confirm's own result, so a confirm that loses a race, or
     whose run was discarded in between, writes and deletes nothing.
   - Confirming again returns the first result with `already_confirmed: true`.

`reader(userId, {prices, graph})` returns the reader that `analyzePortfolio`
takes, so analysis over D1 rows gives the same output as the in-memory
fixtures. `test/portfolio-store-d1.mjs` checks this against the golden total.
`exportPositions` gives CSV that re-imports to the same quantities.
`deletePortfolio` removes sources, runs and positions.

## Address and wallet-reference sources: `worker/lib/portfolio-sources.js` (#229)

Status: **fixture-only.** It is tested on recorded chain answers
(`test/fixtures/portfolio-sources/recorded-reads.json`) and the D1 shim. No
route, scheduler or provider is wired. Tests: `test/portfolio-sources.mjs`.

Nothing here signs, approves or connects a wallet:
- An `address` source is read as a public address.
- A `wallet_ref` source resolves to an address only through the signed-in
  user's own linked or watched wallets (`walletLookup`, scoped by the
  caller). Another user's reference gives 404, the same as a missing one.

`readAddressSource({source_id, address, chains, adapter, resolver, as_of})`:
- `adapter.readChain(chain, address)` returns
  `{ native: {raw, decimals}, tokens: [{contract, raw, decimals}] }`. Raw
  balances are integer strings, scaled exactly by string arithmetic
  (`scaleRaw`). No float is used.
- Assets resolve by chain and contract only (`resolver({chain, contract})`,
  `resolver({chain, native: true})`). An unknown contract is kept with
  `asset_id: null` (`unknown_asset`), never dropped and never matched by
  symbol.
- A zero native balance that was read is an `observed_zero` position. A zero
  token balance is not listed.
- **A chain whose read fails, times out or answers malformed data is
  `unavailable` with its reason.** It yields one `read: "failed"` marker row
  (`raw_ref: "chain:<chain>"`, quantity and value null). The look-through maps
  that row to `unavailable`, never to a zero position.
- The source is `observed`, `observed_zero` (every chain read, nothing held),
  `partial` (some chains failed) or `unavailable` (every chain failed).
- Output is in canonical order (chain, then raw reference). Chain order,
  repeated chains, address case and token order do not change the result.

`D1PortfolioStore.refreshSource(userId, sourceId, {run_key, adapter, resolver, chains, walletLookup, as_of})`:
- The run id is derived from the source and `run_key` (for example the
  scheduler tick). Re-running a key writes nothing more and returns the stored
  result.
- Two concurrent refreshes with one key: one writes, the other returns that
  result and writes nothing. This is the same guarded batch as
  `confirmImport`.
- A refresh replaces the source's earlier positions. When a chain fails, its
  earlier holdings are **not** carried forward as if still observed; the chain
  is the one failed marker until a later read succeeds.
- `listPositions` returns a failed marker with `quantity: null`.
  `exportPositions` exports holdings only and returns `unavailable_markers`,
  the number of markers left out.
- `file` sources are refused (400). Deleting the portfolio or the user
  removes the refresh runs and markers too.

Not done yet: a route that adds an address source, the scheduler tick that calls `refreshSource` (#109),
the providers-backed adapter, and pricing of `native:<chain>` rows by the price
owner.
