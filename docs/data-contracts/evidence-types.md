# Data contract: evidence types and the observation envelope

Owner: #194 (parent #114). Module: `worker/lib/evidence.js`. Tests: `test/evidence-types.mjs`.
Version: `2`. Changing a type, sub-kind or mandatory field is a contract change: bump `EVIDENCE_TAXONOMY_VERSION` and add a changelog entry below. The test enforces both.

## Types

| Type | Can attest | Cannot attest | Sub-kinds | Type-specific mandatory fields |
|---|---|---|---|---|
| `chain_state` | contract or account state at a specific block, and the logs a block emitted | market value; any legal claim; that an event was an incident | `account_balance`, `contract_call`, `tx_count`, `block_tip`, `gas_price`, `event_log` (#508) | `chain_id`, `block_number`, `block_hash`, `finality` |
| `chain_index` | a third party's derived view of history (transfers, token discovery, ownership, off-chain signed votes) | completeness; finality | `token_discovery`, `transfer_history`, `nft_ownership`, `event_logs`, `offchain_governance` | — |
| `market_feed` | a vendor's aggregated price, supply or rate | executable liquidity; independence from other figures of the same vendor | `spot_price`, `fx_rate`, `supply`, `identifier_lookup` | — |
| `protocol_aggregate` | a vendor's computed aggregate (e.g. TVL) | the holdings of any party | `tvl`, `protocol_metadata` | — |
| `marketplace` | listed asks, executed sales and bids — each a separate sub-kind | the value of a specific token; freedom from wash trading | `listed_ask`, `executed_sale`, `bid` | `sub_kind`, `venue` |
| `issuer_disclosure` | what an issuer or attestor stated on a date | that the statement is true; current state | `filing`, `attestation`, `sanctions_list` | `document_date`, `document_hash`, `publisher`, `reviewer`; never labelled live |
| `curated_research` | a reviewed human entry with reviewer and date | live state | `dossier`, `catalog_entry` | `reviewer`, `reviewed_at`; never labelled live |
| `derived` | a computation over cited inputs | anything its inputs cannot | `score`, `capitalization`, `aggregate` | `inputs` |

## Envelope (every observation)

Mandatory keys: `evidence_type`, `source_id`, `licence_id`, `observed_at`, `ingested_at`, `unit`, `locator`, `raw_ref`, `status`. Optional: `sub_kind` (mandatory for `marketplace`), `effective_at` (when it differs from `observed_at`), `lineage` (upstream source ids), `subject_id`, `definition`, `value`, `live`, `dataset` (the dataset an ingest envelope was fetched for, #197).

- Times are ISO-8601.
- `status` is a #119 data-status word (`STATUS_VERSION` 1).
- `locator` is the request identity **without credentials**, built by `safeLocator(method, url)`. It masks path keys, drops secret query parameters and sorts the rest. A path segment after `/v2/` or `/v3/` is masked as `<key>` unless it is an address (`0x` and 40 hex digits). An address is a subject, so two wallets keep two identities.
- `containsCredential` refuses the same path keys anywhere in a text, whatever character follows them: inside JSON (also with `\/` slashes), before a query string or in a sentence (#1352). It has the same address exception. It also checks up to four decoded layers of the text (JSON escapes such as `\u0026`, nested JSON, percent-encoding and HTML entities), so an encoded credential is refused as well.
- It also refuses a key after a double slash, in a URL fragment, in a header pair or a list, or in a `NAME=value` setting. An unquoted number in a key field is not detected. `containsSecretValue(text, secrets)` finds values the caller already knows, through the same decoded layers.
- `containsCredential` also refuses JWTs, Stripe and GitHub token shapes, and a JSON field whose **name ends in** a secret word (`api_key`, `apikey`, `access_token`, `client_secret`, `secret_key`, `private_key`, `password`, `passwd`) and whose value is not `0x`-hex or `<redacted>`. The match is on the field name, not on a substring of the value: `password_hint` or `token_symbol` is not a secret field.
- `raw_ref` points to the immutable raw object (#196). It is `null` until that store exists, which gives a warning.
- `licence_id` comes from the source register (#195). The value `"unregistered"` is allowed until the register exists, with a warning.
- `chain_state` adds `chain_id`, `block_number`, `block_hash` (0x + 64 hex) and `finality` (`latest` | `safe` | `finalized` | `unknown`; the per-chain depth comes from #115).

Validator results (`validateEnvelope`):
- `valid`;
- `rejected`, with stable reason strings such as `chain_state_missing_block_hash`, `marketplace_missing_sub_kind`, `issuer_disclosure_missing_document_date`, `credential_in_locator`, `curated_research_labelled_live`;
- `accepted-with-warning`, for unknown optional fields and a pending `raw_ref` or `licence_id`.

## Rules

1. A factor declares which types satisfy it (#112).
2. Two observations corroborate each other only if their lineages share no upstream source (`independent(a, b)`). Each observation's own `source_id` counts as part of its lineage, so two figures from one vendor never corroborate.
3. `curated_research` and `issuer_disclosure` are never labelled live.
4. A marketplace figure states its sub-kind. A listed ask is never an executed sale.

## Classification of today's outbound call sites

Every outbound call site in `worker/`, as `file#function`: a `fetch()` call, a call to a fetch injected as `fetchImpl` (in production the global fetch, so the call leaves the Worker), and a caller of the `scoringFetch` or `tierFetch` transport wrappers, which counts as a call site of its own. The scanner is `scripts/outbound-call-sites.mjs`, shared with the trust register. The test fails when a new site has no entry, and when a row names a site that no longer exists (a stale row is removed, or re-keyed to where the call moved). `non_evidence` marks deliveries, billing and ops calls.

| Call site | Type | Sub-kind / rule | Note |
|---|---|---|---|
| `worker/lib/providers.js#alchemyRpc` | chain_state | method: alchemy_* → chain_index (token_discovery); eth_* → chain_state |  |
| `worker/lib/providers.js#alchemyRpcBatch` | chain_state | method: alchemy_* → chain_index (token_discovery; alchemy_getAssetTransfers: transfer_history); eth_* → chain_state |  |
| `worker/lib/providers.js#moralisGet` | chain_index | `token_discovery` |  |
| `worker/lib/providers.js#etherscanCall` | chain_state | module=proxy or action=balance → chain_state; tokentx/txlist/getLogs → chain_index (transfer_history, event_logs) |  |
| `worker/lib/providers.js#nodeRpc` | chain_state | `contract_call` |  |
| `worker/lib/prices.js#priceTokens` | market_feed | `spot_price` |  |
| `worker/lib/prices.js#priceNative` | market_feed | `spot_price` |  |
| `worker/lib/prices.js#priceByLlama` | market_feed | `spot_price` |  |
| `worker/lib/prices.js#nativesByLlama` | market_feed | `spot_price` |  |
| `worker/lib/prices.js#priceMultipleNatives` | market_feed | `spot_price` |  |
| `worker/lib/nft.js#alchemyNftCollections` | chain_index | `nft_ownership` | **mixed:** floorEth is a marketplace listed_ask riding in an ownership row |
| `worker/lib/nft.js#moralisNftCollections` | chain_index | `nft_ownership` |  |
| `worker/lib/nft.js#reservoirNftCollections` | marketplace | `listed_ask` | **mixed:** ownership counts ride in a marketplace row |
| `worker/lib/nft.js#tierFetch` | chain_index | `nft_ownership` |  |
| `worker/lib/fx.js#getUsdFxRate` | market_feed | `fx_rate` |  |
| `worker/lib/ingest-adapters.js#fetchObservations` | market_feed | `spot_price` |  |
| `worker/lib/ingest-market-sink.js#fetchTransport` | market_feed | per #162 dataset: price → `spot_price`; supply:* → `supply` | injected `fetchImpl`; no market source is registered by default (#195) |
| `worker/lib/chain/egress.js#rpcCall` | chain_state | read-only JSON-RPC method (#210): eth_getBalance → `account_balance`; eth_call, eth_getCode, eth_getStorageAt → `contract_call`; eth_getTransactionCount → `tx_count`; eth_blockNumber, eth_getBlockBy*, eth_chainId, net_version → `block_tip`; eth_getLogs → `event_log` | injected `fetchImpl`; chain RPC to a registry endpoint |
| `worker/lib/protocols.js#fetchTvl` | protocol_aggregate | `tvl` |  |
| `worker/lib/protocols.js#loadMetadata` | protocol_aggregate | `protocol_metadata` |  |
| `worker/lib/score.js#pillarGovernance` | chain_index | `offchain_governance` |  |
| `worker/lib/sanctions.js#refreshSanctionsList` | issuer_disclosure | `sanctions_list` |  |
| `worker/lib/etherscan-legacy.js#etherscanCall` | chain_state | as providers.js#etherscanCall |  |
| `worker/handlers/onchain.js#getTokenPricesByContract` | market_feed | `spot_price` |  |
| `worker/handlers/protocol-score.js#handleProtocolScore` | protocol_aggregate | `protocol_metadata` |  |
| `worker/handlers/exposure.js#loadProtocolCatalog` | curated_research | `catalog_entry` |  |
| `worker/handlers/gas.js#fetchGasPriceGwei` | chain_state | `gas_price` |  |
| `worker/handlers/report-issue.js#handleReportIssue` | non_evidence | — | GitHub issue creation |
| `worker/handlers/auth-google.js#googleSubject` | non_evidence | — | Google OAuth signing keys |
| `worker/handlers/auth-google.js#handleGoogleCallback` | non_evidence | — | Google OAuth token exchange |
| `worker/lib/email.js#getAccessToken` | non_evidence | — | email provider auth |
| `worker/lib/email.js#send` | non_evidence | — | alert delivery |
| `worker/lib/stripe.js#stripeRequest` | non_evidence | — | billing |
| `worker/lib/telegram.js#getMe` | non_evidence | — | delivery channel check |
| `worker/lib/telegram.js#send` | non_evidence | — | alert delivery |
| `worker/lib/webhook.js#send` | non_evidence | — | alert delivery |

Today no call site produces an envelope. Read paths still record only a provider name (`source: "alchemy"`), and no state read records its block, because every call uses `latest`. The rows marked **mixed** are the cases the issue calls out, where an NFT asking price rides in an ownership row. Adding `evidence_type` beside public `source` fields, additively, is a follow-up per read path.

## Changelog

- **1** (2026-12-09): initial taxonomy — eight types, envelope, corroboration rule, call-site classification (#194).
  Fingerprint: 6fdee2157d97067c22330b6594607bd78d2e4a8f44b519ae1d4fb0194507cc3f
- **2** (2026-12-19): `dataset` added to the optional envelope fields, so #197 ingest envelopes that carry it validate without an `unknown_field` warning. Stale call-site rows removed: `prices.js#cgIdForSymbol` and `#priceBySymbols` (deleted), `prices.js#usdToFiatRate` (now reads through `fx.js#getUsdFxRate`), `index.js#ethCall` (moved to `providers.js#ethCall`), `index.js#fetchSnapshotVotes` (moved to `score.js#pillarGovernance`) and `ingest-market-sink.js#fetchTransport` (calls an injected transport, not `fetch()`). The three NFT tiers keep their rows: they call through `tierFetch`, which the test now counts as a transport wrapper. A stale row now fails the test instead of printing a note (#194).
  Fingerprint: a1ab2882bd05d6be42b027e10c4b4c8a723bdec388c171eb666f99a0fa8a7cd8

The fingerprint is the SHA-256 of `JSON.stringify({ EVIDENCE_TYPES, COMMON_REQUIRED, COMMON_OPTIONAL })` as exported by `worker/lib/evidence.js`. `test/evidence-types.mjs` recomputes it and fails if the entry for the current `EVIDENCE_TAXONOMY_VERSION` does not carry it, so a taxonomy change must come with a version bump or, at least, a deliberate fingerprint update in this changelog.

## In public responses

`evidence_type` stands beside `source` in these responses. The `source` strings
are unchanged. `worker/lib/evidence-labels.js` holds the mapping, applied when
the response is built, so an older cache entry gets it too.

| Response | Where | Types |
|---|---|---|
| `/api/portfolio`, `/api/onchain-snapshot` | each token or position (the amount) | `chain_index` from Alchemy and Moralis; `chain_state` for native balances and `balanceOf` reads |
| the same, and `/api/defi` | `fx` | `market_feed`; `null` for US dollars, which need no rate |
| `/api/nfts` | each chain and collection | `chain_index` for who holds what; `floor_evidence_type` is `marketplace` and `floor_sub_kind` is `listed_ask` when a floor is known |
| `/api/score/{slug}` | the score, and each entry of `inputs` | `derived` for a score, `null` when it is withheld; `protocol_aggregate` for DeFiLlama's figures, `chain_index` for contract age, `null` for `contract_source` (no type covers an explorer's verification record) |

A source without an entry gets `null`, never a guess.
