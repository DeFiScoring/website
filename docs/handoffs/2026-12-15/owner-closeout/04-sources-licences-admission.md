# 4. Source licences, provider permissions and network admission: decisions before any live source

**Rule throughout:** silence is not permission, a missing quote is unknown cost, and no row becomes active without an owner decision reference. Nothing here enables, buys or switches on a source.

**Issues:** #195 (licensed feed, redistribution), #194 (evidence taxonomy), #202 (outside-spend register), #785 (C1 network admission), #786 (C2 Gateway permitted uses and cost), #787 (C3 pinned reads), #853 (N1 news permitted use), #823 (X3 permitted uses by product and jurisdiction), #210 (credential references), #193 (Cloudflare architecture and cost ceiling).

**Evidence prepared elsewhere (not yet on `main`):**
- Draft PR #874: `docs/data-contracts/source-licences.{md,json}`, `worker/lib/licence-register.js` (fail-closed), `test/licence-register.mjs` 45/45.
- Draft PR #884: `docs/data-contracts/cloudflare-qualification.md`, 25 network decisions (Ethereum `candidate-only`, 24 `blocked`), Gateway gate record, 287 fixture checks.
- On `main`: `docs/data-contracts/licence-classes.md`, `provider-registry.md`, `evidence-types.md`.

## 4.1 Source licences (#195)

Terms pages for every candidate and every current upstream were **not read** (network-blocked in the session that prepared #874, and in this one). Every row below is therefore "not read".

| Licence id (from #874) | Upstream | Used today for | Decision the owner records |
|---|---|---|---|
| `lic-coingecko-public-api` | CoinGecko keyless / pro API | price, FX | Does the tier in use permit page display, export and API redistribution? Else withhold price from export and API |
| `lic-defillama-coins` | DefiLlama coins | price fallback | Same as above; never counted as corroboration (shares upstream identifiers) |
| `lic-defillama-api` | DefiLlama API | protocol TVL, `mcap` | Confirm API redistribution; attribution wording |
| `lic-alchemy-nft` | Alchemy NFT | NFT holdings, floor | Display rights; floor withheld from export until confirmed |
| `lic-moralis` | Moralis | balances | Display rights |
| `lic-reservoir` | Reservoir | NFT holdings, floor | Is the service still offered? If not, remove the tier |
| `lic-etherscan-family` | Etherscan and explorers | history, metadata | Inputs only; confirm no republication |
| `lic-public-rpc` | public RPC endpoints | chain state | Endpoint terms; conflicts with the Cloudflare-only pilot rule (#715, #785) |
| `lic-snapshot-hub` | Snapshot hub | governance votes | Inputs only |
| `lic-sanctions-feed` | operator list | screening | Source, freshness, licence |

Owner decisions:

- [ ] **L1.** From a network that can reach the providers, read each terms page; record date read and quoted clauses for requirements R5–R11 (display, cache/store, derive and publish, export, API, attribution, termination). Keep contract documents and quotes for paid plans private.
- [ ] **L2.** Choose: **select** a primary price source and an independent corroborating source (independent lineage, #194), **or** "defer; M1 publishes only fields permitted today".
- [ ] **L3.** Name a circulating-supply source, or accept that `circulating_supply` and anything derived (capitalisation, rank) stays withheld. Today no supply source is fetched.
- [ ] **L4.** Approve wiring `licence-register.js` into live handlers only after L1–L2 (wiring with every row `under_review` withholds all market data).
- [ ] **L5.** For any paid plan: register a #202 row (amount private), and record the effect of termination on stored history.

## 4.2 Network admission (#785 C1)

| Decision | Prepared state (PR #884, fixtures) | Owner input |
|---|---|---|
| 25 production network decisions | Ethereum `candidate-only`; Arbitrum One, Base, BNB, Solana, Polygon PoS, OP Mainnet, Avalanche C, Sui, Aptos, Bitcoin, Cosmos Hub, TON, TRON, Hyperliquid, Plasma, Monad, X Layer, Gnosis, Mantle, Unichain, Linea, Scroll, Stellar, XRP Ledger all `blocked` | Reviewer sign-off per row, with reopen condition |
| Node-family constraints (RAM, disk, peers, resync) | not filled | Dated vendor figures, read by a person on an allowed network |
| Excluded: external RPC, tunnels to third-party nodes, public fallback | encoded as policy | Confirm the exclusion is intended for the pilot |
| Requested vs effective source with reason | emitted under opt-in strict mode; #258 default unchanged | Decide when strict mode becomes default |

- [ ] **N1.** Sign the 25 decisions (reviewer role other than the author), each with a reopen condition.
- [ ] **N2.** Confirm "Ethereum candidate-only" does not authorise live ingestion until 4.3 passes.

## 4.3 Ethereum Gateway eligibility, permitted uses, cost (#786 C2)

Five uses are evaluated separately; no use inherits another's permission: **private review, exported report, public rating, institutional API, connected assistant**.

- [ ] **G1.** Private worksheet (outside the repository): plan eligibility, quoted cost or "no quote", upstream disclosure, SLA claim or "none". Post statuses only (known / unknown) on #786.
- [ ] **G2.** Per use: permitted / not permitted / unknown, each with reviewer and expiry. A lapse is restrictive.
- [ ] **G3.** A test-access decision separate from any commercial release. No purchase or activation from the ticket.

## 4.3b Pinned reads and ingestion (#787 C3, #788 C4): questions before any live source

Fixture work for both is in draft PR #884 (`test/strict-gateway.mjs` 57 checks, `test/ingest-outbox.mjs` 42 checks). In its method matrix, the test and mainnet columns are `unverified`. Nothing has touched a live endpoint or a production binding.

| # | Question for the owner (or the vendor, through the owner) | Why it matters | Default until answered |
|---|---|---|---|
| Q1 | Does the Ethereum Gateway plan permit archival reads (state at old blocks) and `eth_getLogs` over the range sizes #787 tests (799/800/801-block splits)? | Decides whether history can come from the one admitted source, or stays a gap | history `unverified`; no backfill from another provider |
| Q2 | Which methods are supported (`eth_getProof`, `debug_*`, `trace_*`), and at what rate limits? | Bounds the method matrix and the backoff settings | unsupported means not used, with no alternate provider |
| Q3 | Does the plan's terms page permit **storing** raw responses (R2) and **republishing derived values** in each of the 5 uses (4.3)? | Raw-store and derived-data rights are separate from read rights | raw bytes stay private; derived values withheld outside private review |
| Q4 | Is a separate proof or consensus source acceptable, given that a proof anchored to the same gateway is not independent consensus (#787)? | Only an independent source permits a finality claim | no "independently verified" or finality claim |
| Q5 | Approve an **isolated** test namespace for C4: its own D1, R2 and queue, never the existing production bindings (#788)? | #788 forbids direct writes to production bindings | fixture-only |
| Q6 | Starting settings for C4 (batch 10, 5 retries, dead-letter queue): accept them as test settings, with limits set only after measurement? | Avoids presenting unmeasured numbers as limits | `not_measured` |
| Q7 | Who signs the C3 qualification record (reviewer role) and when does it expire? | #786 requires reviewer and expiry per gate | no qualification |

Safe options for C3/C4: (a) continue fixture-only; (b) approve an isolated, metered test run with no production binding and no commercial use; (c) defer. Each needs the Q3 answer before any stored data can be published.

## 4.4 News and governance sources (#853 N1) and products by jurisdiction (#823 X3)

- [ ] **P1.** For each news or governance source proposed for #853: permitted use (display, excerpt, summarise, store), attribution, takedown path. Until recorded, sources stay fixture-only.
- [ ] **P2.** For #823: which products (personal report, client report, API, assistant) may use which source class in which jurisdiction. Depends on the regulatory perimeter decision (#544, packet 07).

## 4.5 Credentials and egress (#210)

- [ ] **K1.** For any source enabled after 4.1–4.3: credential reference, rotation date known (yes/no), revocation path, egress limit. Values stay in Cloudflare secrets; only references in the repository.
