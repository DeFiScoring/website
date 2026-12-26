## Unreleased — Injected fetchImpl calls count as outbound call sites (#194)

The outbound call-site inventory missed calls made through a fetch passed in
as `fetchImpl`. In production that value is the global fetch, so these calls
leave the Worker. The scan now counts them, and the trust register (#541)
uses the same scan.

- `scripts/outbound-call-sites.mjs` is the one scanner for
  `test/evidence-types.mjs` and `scripts/trust-register.mjs`. It counts
  `fetch()`, an injected `fetchImpl()` and callers of the `scoringFetch` and
  `tierFetch` wrappers. Member calls such as `obj.fetchImpl()` and comment
  lines are not counted.
- Two call sites are now classified in `CALL_SITES`
  (`worker/lib/evidence.js`) and in the table in
  `docs/data-contracts/evidence-types.md`:
  - `worker/lib/ingest-market-sink.js#fetchTransport`: `market_feed`, sub-kind
    by #162 dataset (price → `spot_price`, supply → `supply`);
  - `worker/lib/chain/egress.js#rpcCall`: `chain_state` (chain RPC), sub-kind
    by read-only JSON-RPC method (#210).
- Processor mapping in `_data/trust_register.json`, reusing existing rows:
  `fetchTransport` goes to the configured reference feeds row, whose purpose
  and data text now name market-data feeds; `rpcCall` goes to the blockchain
  RPC endpoints row. Both rows still wait for the owner to name the providers
  behind configured hosts. `docs/trust/confirmation-record.md` is regenerated.
- The trust register now fails with `egress-unclassified` when the scan finds
  a site that `CALL_SITES` lacks.
- New checks: `test/evidence-types.mjs` (a synthetic file with a `fetchImpl()`
  call is detected, a member call is not, the two sites classify as above, an
  unclassified new site fails) and `test/trust-register.mjs` (the two sites
  map to the rows above; an unclassified scanned site fails).

Unreleased — Wallet and NFT responses say what kind of evidence a figure is (#194, #198)

- `/api/portfolio`, `/api/onchain-snapshot`, `/api/defi` and `/api/nfts` have an
  `evidence_type` beside `source`. NFT rows also have `floor_evidence_type`,
  because a floor price is a listed ask and not ownership data. No existing field
  changes.
- A failed cache read can be told apart from a missing entry (`cacheRead`), and
  is logged without the full key.
- `/api/score/{slug}` has `evidence_type` too: `derived` for the score, and one for each
  input. Whether a contract's source is verified gets `null`, because no type covers it.
