# Decision record: first non-EVM adapter (#187)

**Status:** proposed, 2026-12-15. Evidence is in place; the owner decision is pending (through S15). This record builds no adapter. The adapter follow-up is #211, and S10 owns the selected adapter.

**Recommendation:** **Bitcoin first.** Bitcoin is the only single non-EVM addition that moves native-asset coverage materially. On this snapshot it takes cap-weighted native coverage from 17.5% to 86.0%. Each alternative adds 4 points or less.

Two conditions must be cleared before the adapter is activated:
- the licence review of the read source, since the hosted API's terms are unclear (#195);
- the Bitcoin address-spelling rule in `identifiers.md` (S08).

**Machine-readable record:** [`first-non-evm-adapter.json`](first-non-evm-adapter.json).

**Calculator:** [`scripts/coverage/non-evm-coverage.mjs`](../../scripts/coverage/non-evm-coverage.mjs), tested by [`test/non-evm-coverage.mjs`](../../test/non-evm-coverage.mjs) on a synthetic snapshot.

## Replaying a snapshot

Use the original unquoted, comma-delimited format. Each row needs a unique positive integer rank, a unique CoinGecko ID, a nonnegative decimal USD market cap, asset type, home chain, chain family, retrieval timestamp and source URL. Use the explicit `unknown` category for unresolved chains, and write asset types and chain families in lower case. Retrieval times are UTC, for example `2026-12-15T10:45:22Z`. Zero is a valid observation. Missing values, invalid numbers, repeated identities and a nonpositive or nonfinite total for either cohort stop the comparison. Errors identify a field or row without printing the source data.

Run `node --import ./test/lib/net-guard.mjs test/non-evm-coverage.mjs` to verify the synthetic cases. Compare the reported digest with the one below before using any replay as historical evidence. Capitalization coverage does not measure protocol activity or authorize a network.

## Evidence provenance

| Item | Detail |
| :--- | :--- |
| Snapshot | CoinGecko `coins/markets`, top 100 by market cap in USD. Retrieved 2026-12-15T10:45:22Z. Data provided by [CoinGecko](https://www.coingecko.com/en/api). Market cap is CoinGecko's circulating supply × price ([methodology](https://www.coingecko.com/en/methodology)). |
| Snapshot sha256 | `684b02dd1c272f44258eed4bd0428fe99db6542e99a55e3af0e5368c5d31077e` (CSV of the 100 raw rows) |
| Snapshot in repo? | **No.** It is third-party market data retrieved without a commercial licence, and CoinGecko's terms need separately agreed rights for redistribution. This repository is public. Holders of the file reproduce every figure with `node scripts/coverage/non-evm-coverage.mjs <snapshot.csv>`. |
| Network facts | Gathered by an external browsing assistant from primary sources, 2026-12-15T10:45:17Z to 11:00:39Z. Each row below carries its source URL. This container's network policy does not reach those hosts, so the facts were **not re-fetched here**. Items after June 2026 (for example Solana's Alpenglow activation) are recorded as reported. |
| Relation to #111 | This is an external snapshot, **not** the #111 dated cohort snapshot. When #111 publishes one, rerun the calculator on it and replace the tables. The method does not change. |

## Classification rules

- **Coverage.** An asset is covered when its home chain is readable by the adapters in a scenario.
- **Supported EVM.** The 11 networks in `worker/lib/chains.js` today.
- **Unknown home chain.** This applies, for example, to multi-chain stablecoins with no single canonical issuance. Such an asset is never covered and is listed separately (31 rows, 17.1% of top-100 cap). It is never assigned a chain.
- **Reviewed overrides** to the assistant's tags, with reasons in the JSON:
  - **TRON** becomes `tron`, not `evm`. Its addresses are base58check and its API is not Ethereum JSON-RPC, so the EVM adapter cannot read it.
  - **XRP Ledger** becomes `xrpl`, so the XRPL scenario adds only XRPL.

## Measured coverage (snapshot 2026-12-15)

**Native assets** (`native_l1`, `native_l2_gas`): 38 assets in the top 100. Bitway and Midnight have an unknown family (0.3% of native cap).

| Scenario | Native assets covered | Entity share | Cap-weighted |
| :--- | ---: | ---: | ---: |
| S0: supported EVM chains (today) | 3 | 7.9% | 17.1% |
| S1: any EVM chain (registry extension) | 8 | 21.1% | 17.5% |
| **S2: S1 + Bitcoin** | 9 | 23.7% | **86.0%** |
| S3: S1 + XRP Ledger | 9 | 23.7% | 21.1% |
| S4: S1 + Solana | 9 | 23.7% | 20.0% |
| S5: S1 + TRON | 9 | 23.7% | 19.5% |
| S6: S1 + Bitcoin + XRPL + Solana | 11 | 28.9% | 92.1% |

Native cap by family:

| Family | Share of native cap |
| :--- | ---: |
| bitcoin_utxo | 68.5% |
| evm | 17.5% |
| xrpl | 3.6% |
| other UTXO | 3.0% |
| solana | 2.5% |
| other account-model | 2.3% |
| tron | 2.0% |
| cosmos and move | 0.2% each |
| unknown | 0.3% |

**All top-100 rows, by home chain.** The 31 unknown rows count as not covered.

| Scenario | Covered | Cap-weighted |
| :--- | ---: | ---: |
| S0 | 26 | 15.9% |
| S1 | 34 | 16.6% |
| S2 (+ Bitcoin) | 35 | 70.2% |
| S3 (+ XRPL) | 35 | 19.4% |
| S4 (+ Solana) | 39 | 18.7% |
| S5 (+ TRON) | 37 | 18.3% |
| S6 | 41 | 75.1% |

**Reading the tables**
- **Bitcoin** dominates cap-weighted coverage.
- **Solana** adds the most entities among the alternatives: 4 tokens issued on Solana as well as SOL. This makes it the natural second adapter for token coverage.
- **XRPL and TRON** each add one native asset plus 2.0–3.6% of native cap. XRPL's further asset in this snapshot, RLUSD, has an unknown home chain.

No figure here is a rating of any asset or network.

## What a Bitcoin adapter must supply

| Need | Evidence (retrieved 2026-12-15) | Consequence for the adapter |
| :--- | :--- | :--- |
| Address formats | Legacy P2PKH/P2SH addresses are Base58Check and case-sensitive ([dev guide](https://developer.bitcoin.org/reference/transactions.html)). SegWit addresses are Bech32 (BIP 173) and Bech32m (BIP 350). Encoders emit lower case and decoders reject mixed case ([BIP 173](https://github.com/bitcoin/bips/blob/master/bip-0173.mediawiki), [BIP 350](https://github.com/bitcoin/bips/blob/master/bip-0350.mediawiki)). | `identifiers.md` defines the `bip122` chain reference but no address-spelling rule. Proposed rule for S08: Base58Check is exact; Bech32/Bech32m is accepted all-lower or all-upper, rejected if mixed, and canonically lower. Wallet input validation (`worker/index.js`, 40-hex EVM only) must accept these formats through S08/S10. |
| Ledger model | UTXO ([dev guide](https://developer.bitcoin.org/devguide/transactions.html)) | A balance is the sum of an address's unspent outputs. Extended keys and token protocols on Bitcoin are out of scope until decided. |
| Finality | Proof of work, greatest cumulative work, probabilistic settlement. The developer guide cites six confirmations for high-value payments as policy, not protocol ([block chain](https://developer.bitcoin.org/devguide/block_chain.html), [payments](https://developer.bitcoin.org/devguide/payment_processing.html)). | Confirmation depth is a model-version parameter (#176), set after baseline measurement. It is not hard-coded. |
| Supply | `gettxoutsetinfo` reports the UTXO-set amount ([Core RPC](https://bitcoincore.org/en/doc/30.0.0/rpc/blockchain/gettxoutsetinfo/)). Blockchain.com `q/totalbc` reports issuance (2,011,992,500,000,000 sat on 2026-12-15). CoinGecko uses its own circulating definition. | Report which supply definition each figure uses. A lost-coin-adjusted float is unknown, and none is invented. |
| Read source without an owner node | Mempool Space REST ([docs](https://mempool.space/docs/api/rest)): no key was needed for the tested reads; rate limits are enforced but not published numerically; commercial use and derived-data rights are **unclear** ([terms](https://mempool.space/terms-of-service)). | Activation is blocked on licence review (#195) or a contracted source. An owner-operated node stays the later path (register row `non-evm-node`, M3, #202). No M0–M2 item depends on it. |
| Workers cost and limits | Not measured | Per-address HTTP reads sit inside the existing subrequest budget. Measure on the first fixture run of #211; until then the cost reads "to be set after baseline measurement". |
| Chain registry impact | `worker/lib/chains.js` is keyed by EVM `chainId` | Needs a CAIP-2 `bip122` entry that does not pretend to be EVM (S08 owns the registry). The spam filter's non-EVM ticker list (`worker/lib/spam-filter.js`) must stop treating real BTC as a clone, while still catching ERC-20 look-alikes. |

### Factor evidence for the native card (Bitcoin and baselines)

| Network | Concentration | Client diversity | Incidents since 2018 |
| :--- | :--- | :--- | :--- |
| Bitcoin | Pool hashrate, 1 week to 2026-12-14 ([mempool](https://mempool.space/api/v1/mining/hashrate/pools/1w)): top 1 24.9%, top 3 60.8%, top 5 79.3%. Pools are not miner ownership. | Reachable nodes on [Coin Dance](https://coin.dance/nodes), 2026-12-15: Bitcoin Core 21,187 of 22,896 (92.5%), Knots 1,681. These are observed nodes, not miners. | **Unknown**: no qualifying reorganisation or halt was verified. This is not recorded as "none". |
| XRP Ledger | 35 keys on each signed list ([unl.xrplf.org](https://unl.xrplf.org/), [vl.ripple.com](https://vl.ripple.com/)). Operator common control is unknown. | All 35 listed validators report rippled ([XRPSCAN](https://api.xrpscan.com/api/v1/validators)). | 2024 validation stalls up to 2 minutes ([rippled 2.2.2](https://xrpl.org/blog/2024/rippled-2.2.2)). A reported halt of about 64 minutes on 2025-02-04, from an [SEC filing](https://www.sec.gov/Archives/edgar/data/1683471/000089418926013814/ck0001683471-20260429.htm); no official post-mortem was found. |
| Solana | Stake by node identity, 2026-12-15: top 1 3.98%, top 3 10.6%, top 5 15.5% ([getVoteAccounts](https://solana.com/developers/docs/rpc/http/getvoteaccounts)). Identity is not ownership. | Agave family 81.6%, Firedancer family 17.95% ([SolPilled](https://solpilled.com/data/network-validators/), self-reported IDs) | Seven official post-mortems, 2020–2024, with stalls of about 4.5 to 17 hours ([status history](https://status.solana.com/history)) |
| Ethereum (baseline) | Rated 7-day pool view: Lido 21.05%. Categories overlap, so disjoint top-3/5 is unknown ([Rated](https://explorer.rated.network/)). | Consensus clients: Lighthouse 49.9%. Execution clients: Geth 50.1% ([clientdiversity.org](https://clientdiversity.org/)). | Minority split 2021-08-27 ([Geth post-mortem](https://github.com/ethereum/go-ethereum/blob/master/docs/postmortems/2021-08-22-split-postmortem.md)). Finality delays 2023-05-11 and 2023-05-12 ([Prysm post-mortems](https://prysm.offchainlabs.com/docs/resources/mainnet-postmortems/)). |

The alternatives' public endpoints are explicitly not for production:
- **XRPL:** "Ripple's public servers are not for sustained or business use" ([public servers](https://xrpl.org/docs/tutorials/public-servers)).
- **Solana:** "The public RPC endpoints are not intended for production applications" ([clusters](https://solana.com/developers/docs/references/clusters)).

Either would need a contracted provider or an owner node, which is a further reason they come after Bitcoin.

## Open dependencies (not decided here)

1. **Licences.** The hosted read source for Bitcoin, and CoinGecko rights for publishing coverage figures from its data. This is licence review #195, and it is an owner decision. Until it is settled, the figures above stay in this research record and are not product copy.
2. **#111 cohort snapshot.** Rerun the calculator on it when it exists. The first-25 cohort must list every native asset as rated, or withheld with a reason.
3. **Bitcoin address-spelling rule** in `identifiers.md` (S08).
4. **Owner decision on adapter order.** The proposal is Bitcoin, then Solana for token coverage. S10 builds the adapter under #211.
