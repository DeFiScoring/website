<!-- Generated from cloudflare-network-admission.json by scripts/network-admission-view.mjs. Do not edit by hand. -->
# Cloudflare network admission (#785)

Record revision `2026-12-23.1` · schema `network-admission/1` · pilot #712

**Policy `cloudflare-strict-source` (strict).** Every hosted service and every chain read source is Cloudflare-native. A network without such a source is blocked.

Excluded: `self_hosted_node`, `external_rpc`, `tunnel_to_third_party_node`, `public_fallback_endpoint`.

The strict policy is a separate, opt-in mode. The default routing mode (routing revisions, #258) is unchanged.

A bridge deposit or withdrawal event is evidence on its source network only. It never establishes coverage of the destination network.

## Production decisions (25)

blocked: 24 · candidate-only: 1

| Network | Family | Chain ID | Decision | Requested | Effective | Reason | Reviewer |
|---|---|---|---|---|---|---|---|
| Ethereum | evm-l1 | 1 | candidate-only | `cloudflare_ethereum_gateway` | `fixture` | `candidate_not_admitted` | role:owner |
| Arbitrum One | arbitrum-nitro | 42161 | blocked | `cloudflare_native` | `none` | `no_cloudflare_native_source` | role:owner |
| Base | op-stack | 8453 | blocked | `cloudflare_native` | `none` | `no_cloudflare_native_source` | role:owner |
| BNB Smart Chain | bsc | 56 | blocked | `cloudflare_native` | `none` | `no_cloudflare_native_source` | role:owner |
| Solana | solana | unverified (cluster identity: genesis hash) | blocked | `cloudflare_native` | `none` | `no_cloudflare_native_source` | role:owner |
| Polygon PoS | polygon-pos | 137 | blocked | `cloudflare_native` | `none` | `no_cloudflare_native_source` | role:owner |
| OP Mainnet | op-stack | 10 | blocked | `cloudflare_native` | `none` | `no_cloudflare_native_source` | role:owner |
| Avalanche C-Chain | avalanche | 43114 | blocked | `cloudflare_native` | `none` | `no_cloudflare_native_source` | role:owner |
| Sui | sui | unverified (chain identifier) | blocked | `cloudflare_native` | `none` | `no_cloudflare_native_source` | role:owner |
| Aptos | aptos | 1 (Aptos mainnet chain id) | blocked | `cloudflare_native` | `none` | `no_cloudflare_native_source` | role:owner |
| Bitcoin | bitcoin | unverified (no numeric chain id; identity is the genesis block) | blocked | `cloudflare_native` | `none` | `no_cloudflare_native_source` | role:owner |
| Cosmos Hub | cosmos-sdk | cosmoshub-4 | blocked | `cloudflare_native` | `none` | `no_cloudflare_native_source` | role:owner |
| TON | ton | unverified (workchain and zerostate) | blocked | `cloudflare_native` | `none` | `no_cloudflare_native_source` | role:owner |
| TRON | tron | unverified (to be pinned at qualification) | blocked | `cloudflare_native` | `none` | `no_cloudflare_native_source` | role:owner |
| Hyperliquid | hyperliquid | unverified (HyperCore and HyperEVM are separate identities) | blocked | `cloudflare_native` | `none` | `no_cloudflare_native_source` | role:owner |
| Plasma | evm-l1 | unverified (to be pinned at qualification) | blocked | `cloudflare_native` | `none` | `no_cloudflare_native_source` | role:owner |
| Monad | monad | unverified (to be pinned at qualification) | blocked | `cloudflare_native` | `none` | `no_cloudflare_native_source` | role:owner |
| X Layer | evm-l2 | unverified (to be pinned at qualification) | blocked | `cloudflare_native` | `none` | `no_cloudflare_native_source` | role:owner |
| Gnosis | evm-l1 | 100 | blocked | `cloudflare_native` | `none` | `no_cloudflare_native_source` | role:owner |
| Mantle | evm-l2 | 5000 | blocked | `cloudflare_native` | `none` | `no_cloudflare_native_source` | role:owner |
| Unichain | op-stack | 130 | blocked | `cloudflare_native` | `none` | `no_cloudflare_native_source` | role:owner |
| Linea | evm-l2 | 59144 | blocked | `cloudflare_native` | `none` | `no_cloudflare_native_source` | role:owner |
| Scroll | evm-l2 | 534352 | blocked | `cloudflare_native` | `none` | `no_cloudflare_native_source` | role:owner |
| Stellar | stellar | Public Global Stellar Network ; September 2015 (network passphrase) | blocked | `cloudflare_native` | `none` | `no_cloudflare_native_source` | role:owner |
| XRP Ledger | xrpl | 0 (network id) | blocked | `cloudflare_native` | `none` | `no_cloudflare_native_source` | role:owner |

### Per-network detail

#### Ethereum

- **genesis:** 0xd4e56740f876aef8c010b86a40d5f56745a118d0906a34e69aec8c0db1cb8fa3
- **client:** Cloudflare Ethereum Gateway (managed; client not disclosed)
- **source_mode:** cloudflare_ethereum_gateway
- **method_set:** `eth_chainId`, `eth_blockNumber`, `eth_getBlockByNumber`, `eth_getBlockByHash`, `eth_getLogs`, `eth_call`, `eth_getTransactionReceipt`
- **finality:** finalized block tag; checkpoint policy per docs/data-contracts/finality-and-checkpoints.md (rule approved by the owner (D07); lag not measured yet)
- **trust:** single_gateway_unverified
- **history:** unverified (archive depth per method is measured in C3 (#787))
- **gap_handling:** contiguous ranges only; a gap stops the partition (C4, #788)
- **recovery:** rewind to last finalized checkpoint (C5, #789)
- **rights:** unverified (C2 (#786) private worksheet; published as pass / unresolved / blocked only)
- **cost_status:** unknown
- **reopen_condition:** Admission requires C2 gates passed with reviewer and expiry, C3 qualification on chain 1 recorded, and owner sign-off.

#### Arbitrum One

- **genesis:** unverified (to be pinned at qualification)
- **client:** none (no Cloudflare-native source)
- **source_mode:** none
- **method_set:** none
- **finality:** unverified (not assessed while no Cloudflare-native source exists)
- **trust:** none
- **history:** unverified (not assessed)
- **gap_handling:** no ingestion; the network is research catalog only
- **recovery:** not applicable while blocked
- **rights:** unverified (not assessed)
- **cost_status:** unknown
- **reopen_condition:** A Cloudflare-native source for this network is separately approved and passes the C2 eligibility gates and the C3 read qualification.

#### Base

- **genesis:** unverified (to be pinned at qualification)
- **client:** none (no Cloudflare-native source)
- **source_mode:** none
- **method_set:** none
- **finality:** unverified (not assessed while no Cloudflare-native source exists)
- **trust:** none
- **history:** unverified (not assessed)
- **gap_handling:** no ingestion; the network is research catalog only
- **recovery:** not applicable while blocked
- **rights:** unverified (not assessed)
- **cost_status:** unknown
- **reopen_condition:** A Cloudflare-native source for this network is separately approved and passes the C2 eligibility gates and the C3 read qualification.

#### BNB Smart Chain

- **genesis:** unverified (to be pinned at qualification)
- **client:** none (no Cloudflare-native source)
- **source_mode:** none
- **method_set:** none
- **finality:** unverified (not assessed while no Cloudflare-native source exists)
- **trust:** none
- **history:** unverified (not assessed)
- **gap_handling:** no ingestion; the network is research catalog only
- **recovery:** not applicable while blocked
- **rights:** unverified (not assessed)
- **cost_status:** unknown
- **reopen_condition:** A Cloudflare-native source for this network is separately approved and passes the C2 eligibility gates and the C3 read qualification.

#### Solana

- **genesis:** 5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d
- **client:** none (no Cloudflare-native source)
- **source_mode:** none
- **method_set:** none
- **finality:** unverified (not assessed while no Cloudflare-native source exists)
- **trust:** none
- **history:** unverified (not assessed)
- **gap_handling:** no ingestion; the network is research catalog only
- **recovery:** not applicable while blocked
- **rights:** unverified (not assessed)
- **cost_status:** unknown
- **reopen_condition:** A Cloudflare-native source for this network is separately approved and passes the C2 eligibility gates and the C3 read qualification.

#### Polygon PoS

- **genesis:** unverified (to be pinned at qualification)
- **client:** none (no Cloudflare-native source)
- **source_mode:** none
- **method_set:** none
- **finality:** unverified (not assessed while no Cloudflare-native source exists)
- **trust:** none
- **history:** unverified (not assessed)
- **gap_handling:** no ingestion; the network is research catalog only
- **recovery:** not applicable while blocked
- **rights:** unverified (not assessed)
- **cost_status:** unknown
- **reopen_condition:** A Cloudflare-native source for this network is separately approved and passes the C2 eligibility gates and the C3 read qualification.

#### OP Mainnet

- **genesis:** unverified (to be pinned at qualification)
- **client:** none (no Cloudflare-native source)
- **source_mode:** none
- **method_set:** none
- **finality:** unverified (not assessed while no Cloudflare-native source exists)
- **trust:** none
- **history:** unverified (not assessed)
- **gap_handling:** no ingestion; the network is research catalog only
- **recovery:** not applicable while blocked
- **rights:** unverified (not assessed)
- **cost_status:** unknown
- **reopen_condition:** A Cloudflare-native source for this network is separately approved and passes the C2 eligibility gates and the C3 read qualification.

#### Avalanche C-Chain

- **genesis:** unverified (to be pinned at qualification)
- **client:** none (no Cloudflare-native source)
- **source_mode:** none
- **method_set:** none
- **finality:** unverified (not assessed while no Cloudflare-native source exists)
- **trust:** none
- **history:** unverified (not assessed)
- **gap_handling:** no ingestion; the network is research catalog only
- **recovery:** not applicable while blocked
- **rights:** unverified (not assessed)
- **cost_status:** unknown
- **reopen_condition:** A Cloudflare-native source for this network is separately approved and passes the C2 eligibility gates and the C3 read qualification.

#### Sui

- **genesis:** unverified (to be pinned at qualification)
- **client:** none (no Cloudflare-native source)
- **source_mode:** none
- **method_set:** none
- **finality:** unverified (not assessed while no Cloudflare-native source exists)
- **trust:** none
- **history:** unverified (not assessed)
- **gap_handling:** no ingestion; the network is research catalog only
- **recovery:** not applicable while blocked
- **rights:** unverified (not assessed)
- **cost_status:** unknown
- **reopen_condition:** A Cloudflare-native source for this network is separately approved and passes the C2 eligibility gates and the C3 read qualification.

#### Aptos

- **genesis:** unverified (to be pinned at qualification)
- **client:** none (no Cloudflare-native source)
- **source_mode:** none
- **method_set:** none
- **finality:** unverified (not assessed while no Cloudflare-native source exists)
- **trust:** none
- **history:** unverified (not assessed)
- **gap_handling:** no ingestion; the network is research catalog only
- **recovery:** not applicable while blocked
- **rights:** unverified (not assessed)
- **cost_status:** unknown
- **reopen_condition:** A Cloudflare-native source for this network is separately approved and passes the C2 eligibility gates and the C3 read qualification.

#### Bitcoin

- **genesis:** 000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f
- **client:** none (no Cloudflare-native source)
- **source_mode:** none
- **method_set:** none
- **finality:** unverified (not assessed while no Cloudflare-native source exists)
- **trust:** none
- **history:** unverified (not assessed)
- **gap_handling:** no ingestion; the network is research catalog only
- **recovery:** not applicable while blocked
- **rights:** unverified (not assessed)
- **cost_status:** unknown
- **reopen_condition:** A Cloudflare-native source for this network is separately approved and passes the C2 eligibility gates and the C3 read qualification.

#### Cosmos Hub

- **genesis:** unverified (to be pinned at qualification)
- **client:** none (no Cloudflare-native source)
- **source_mode:** none
- **method_set:** none
- **finality:** unverified (not assessed while no Cloudflare-native source exists)
- **trust:** none
- **history:** unverified (not assessed)
- **gap_handling:** no ingestion; the network is research catalog only
- **recovery:** not applicable while blocked
- **rights:** unverified (not assessed)
- **cost_status:** unknown
- **reopen_condition:** A Cloudflare-native source for this network is separately approved and passes the C2 eligibility gates and the C3 read qualification.

#### TON

- **genesis:** unverified (to be pinned at qualification)
- **client:** none (no Cloudflare-native source)
- **source_mode:** none
- **method_set:** none
- **finality:** unverified (not assessed while no Cloudflare-native source exists)
- **trust:** none
- **history:** unverified (not assessed)
- **gap_handling:** no ingestion; the network is research catalog only
- **recovery:** not applicable while blocked
- **rights:** unverified (not assessed)
- **cost_status:** unknown
- **reopen_condition:** A Cloudflare-native source for this network is separately approved and passes the C2 eligibility gates and the C3 read qualification.

#### TRON

- **genesis:** unverified (to be pinned at qualification)
- **client:** none (no Cloudflare-native source)
- **source_mode:** none
- **method_set:** none
- **finality:** unverified (not assessed while no Cloudflare-native source exists)
- **trust:** none
- **history:** unverified (not assessed)
- **gap_handling:** no ingestion; the network is research catalog only
- **recovery:** not applicable while blocked
- **rights:** unverified (not assessed)
- **cost_status:** unknown
- **reopen_condition:** A Cloudflare-native source for this network is separately approved and passes the C2 eligibility gates and the C3 read qualification.

#### Hyperliquid

- **genesis:** unverified (to be pinned at qualification)
- **client:** none (no Cloudflare-native source)
- **source_mode:** none
- **method_set:** none
- **finality:** unverified (not assessed while no Cloudflare-native source exists)
- **trust:** none
- **history:** unverified (not assessed)
- **gap_handling:** no ingestion; the network is research catalog only
- **recovery:** not applicable while blocked
- **rights:** unverified (not assessed)
- **cost_status:** unknown
- **reopen_condition:** A Cloudflare-native source for this network is separately approved and passes the C2 eligibility gates and the C3 read qualification.

#### Plasma

- **genesis:** unverified (to be pinned at qualification)
- **client:** none (no Cloudflare-native source)
- **source_mode:** none
- **method_set:** none
- **finality:** unverified (not assessed while no Cloudflare-native source exists)
- **trust:** none
- **history:** unverified (not assessed)
- **gap_handling:** no ingestion; the network is research catalog only
- **recovery:** not applicable while blocked
- **rights:** unverified (not assessed)
- **cost_status:** unknown
- **reopen_condition:** A Cloudflare-native source for this network is separately approved and passes the C2 eligibility gates and the C3 read qualification.

#### Monad

- **genesis:** unverified (to be pinned at qualification)
- **client:** none (no Cloudflare-native source)
- **source_mode:** none
- **method_set:** none
- **finality:** unverified (not assessed while no Cloudflare-native source exists)
- **trust:** none
- **history:** unverified (not assessed)
- **gap_handling:** no ingestion; the network is research catalog only
- **recovery:** not applicable while blocked
- **rights:** unverified (not assessed)
- **cost_status:** unknown
- **reopen_condition:** A Cloudflare-native source for this network is separately approved and passes the C2 eligibility gates and the C3 read qualification.

#### X Layer

- **genesis:** unverified (to be pinned at qualification)
- **client:** none (no Cloudflare-native source)
- **source_mode:** none
- **method_set:** none
- **finality:** unverified (not assessed while no Cloudflare-native source exists)
- **trust:** none
- **history:** unverified (not assessed)
- **gap_handling:** no ingestion; the network is research catalog only
- **recovery:** not applicable while blocked
- **rights:** unverified (not assessed)
- **cost_status:** unknown
- **reopen_condition:** A Cloudflare-native source for this network is separately approved and passes the C2 eligibility gates and the C3 read qualification.

#### Gnosis

- **genesis:** unverified (to be pinned at qualification)
- **client:** none (no Cloudflare-native source)
- **source_mode:** none
- **method_set:** none
- **finality:** unverified (not assessed while no Cloudflare-native source exists)
- **trust:** none
- **history:** unverified (not assessed)
- **gap_handling:** no ingestion; the network is research catalog only
- **recovery:** not applicable while blocked
- **rights:** unverified (not assessed)
- **cost_status:** unknown
- **reopen_condition:** A Cloudflare-native source for this network is separately approved and passes the C2 eligibility gates and the C3 read qualification.

#### Mantle

- **genesis:** unverified (to be pinned at qualification)
- **client:** none (no Cloudflare-native source)
- **source_mode:** none
- **method_set:** none
- **finality:** unverified (not assessed while no Cloudflare-native source exists)
- **trust:** none
- **history:** unverified (not assessed)
- **gap_handling:** no ingestion; the network is research catalog only
- **recovery:** not applicable while blocked
- **rights:** unverified (not assessed)
- **cost_status:** unknown
- **reopen_condition:** A Cloudflare-native source for this network is separately approved and passes the C2 eligibility gates and the C3 read qualification.

#### Unichain

- **genesis:** unverified (to be pinned at qualification)
- **client:** none (no Cloudflare-native source)
- **source_mode:** none
- **method_set:** none
- **finality:** unverified (not assessed while no Cloudflare-native source exists)
- **trust:** none
- **history:** unverified (not assessed)
- **gap_handling:** no ingestion; the network is research catalog only
- **recovery:** not applicable while blocked
- **rights:** unverified (not assessed)
- **cost_status:** unknown
- **reopen_condition:** A Cloudflare-native source for this network is separately approved and passes the C2 eligibility gates and the C3 read qualification.

#### Linea

- **genesis:** unverified (to be pinned at qualification)
- **client:** none (no Cloudflare-native source)
- **source_mode:** none
- **method_set:** none
- **finality:** unverified (not assessed while no Cloudflare-native source exists)
- **trust:** none
- **history:** unverified (not assessed)
- **gap_handling:** no ingestion; the network is research catalog only
- **recovery:** not applicable while blocked
- **rights:** unverified (not assessed)
- **cost_status:** unknown
- **reopen_condition:** A Cloudflare-native source for this network is separately approved and passes the C2 eligibility gates and the C3 read qualification.

#### Scroll

- **genesis:** unverified (to be pinned at qualification)
- **client:** none (no Cloudflare-native source)
- **source_mode:** none
- **method_set:** none
- **finality:** unverified (not assessed while no Cloudflare-native source exists)
- **trust:** none
- **history:** unverified (not assessed)
- **gap_handling:** no ingestion; the network is research catalog only
- **recovery:** not applicable while blocked
- **rights:** unverified (not assessed)
- **cost_status:** unknown
- **reopen_condition:** A Cloudflare-native source for this network is separately approved and passes the C2 eligibility gates and the C3 read qualification.

#### Stellar

- **genesis:** unverified (to be pinned at qualification)
- **client:** none (no Cloudflare-native source)
- **source_mode:** none
- **method_set:** none
- **finality:** unverified (not assessed while no Cloudflare-native source exists)
- **trust:** none
- **history:** unverified (not assessed)
- **gap_handling:** no ingestion; the network is research catalog only
- **recovery:** not applicable while blocked
- **rights:** unverified (not assessed)
- **cost_status:** unknown
- **reopen_condition:** A Cloudflare-native source for this network is separately approved and passes the C2 eligibility gates and the C3 read qualification.

#### XRP Ledger

- **genesis:** unverified (to be pinned at qualification)
- **client:** none (no Cloudflare-native source)
- **source_mode:** none
- **method_set:** none
- **finality:** unverified (not assessed while no Cloudflare-native source exists)
- **trust:** none
- **history:** unverified (not assessed)
- **gap_handling:** no ingestion; the network is research catalog only
- **recovery:** not applicable while blocked
- **rights:** unverified (not assessed)
- **cost_status:** unknown
- **reopen_condition:** A Cloudflare-native source for this network is separately approved and passes the C2 eligibility gates and the C3 read qualification.

## Test namespaces (never production)

| Namespace | Network | Chain ID | Purpose |
|---|---|---|---|
| test | Sepolia | 11155111 | Gateway test reads (C3, #787) |
| fixture | Fixture chain | 31337 (local simulator id, test/sim/chain.mjs) | offline fixtures |

## Node families

Running any of these clients is node hosting, which the strict policy excludes on Cloudflare. Vendor figures are recorded only with a dated link; `unverified` means no reviewer has dated one yet.

| Family | Clients | RAM | Persistent disk | Peer transport | Resync | Operator | Vendor links |
|---|---|---|---|---|---|---|---|
| evm-l1 | Ethereum execution and consensus clients (geth, reth, erigon, nethermind + a beacon client) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | https://ethereum.org/en/developers/docs/nodes-and-clients/ (checked never) |
| op-stack | op-node + op-geth or op-reth, plus an L1 endpoint | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | https://docs.optimism.io/operators/node-operators/rollup-node (checked never) |
| arbitrum-nitro | Nitro node, plus an L1 endpoint and beacon endpoint | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | https://docs.arbitrum.io/run-arbitrum-node/run-full-node (checked never) |
| bsc | BSC geth fork | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | https://docs.bnbchain.org/bnb-smart-chain/developers/node_operators/full_node/ (checked never) |
| polygon-pos | Bor + Heimdall | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | https://docs.polygon.technology/pos/how-to/full-node/full-node-binaries/ (checked never) |
| avalanche | AvalancheGo | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | https://build.avax.network/docs/nodes (checked never) |
| evm-l2 | Vendor-specific L2 node (sequencer feed + L1 endpoint) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | none recorded |
| solana | Agave / Firedancer RPC node | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | https://docs.anza.xyz/operations/requirements (checked never) |
| sui | sui-node full node | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | https://docs.sui.io/guides/operator/sui-full-node (checked never) |
| aptos | aptos-node full node | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | https://aptos.dev/network/nodes/full-node (checked never) |
| bitcoin | Bitcoin Core | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | https://bitcoin.org/en/full-node (checked never) |
| cosmos-sdk | gaiad (CometBFT) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | https://hub.cosmos.network/main/hub-tutorials/join-mainnet (checked never) |
| ton | TON full node / liteserver | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | https://docs.ton.org/v3/guidelines/nodes/running-nodes/full-node (checked never) |
| tron | java-tron FullNode | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | https://tronprotocol.github.io/documentation-en/using_javatron/installing_javatron/ (checked never) |
| hyperliquid | Hyperliquid non-validator node | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | none recorded |
| monad | Monad full node | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | none recorded |
| stellar | stellar-core + Horizon or Stellar RPC | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | https://developers.stellar.org/docs/validators/admin-guide/prerequisites (checked never) |
| xrpl | rippled | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | unverified (vendor figure to be recorded with a dated link) | https://xrpl.org/docs/infrastructure/installation/system-requirements (checked never) |
