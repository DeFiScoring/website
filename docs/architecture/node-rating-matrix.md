<!-- Generated from node-rating-matrix.json by scripts/node-rating-matrix.mjs. Do not edit by hand. -->
# What each rating reads from a chain, and how far it is

**Approved to use a node: `control_events` on ethereum, and nothing else.** That is a decision, not a test, and **no real node has been tested**. A result against the simulator shows the code, not a node. This page is an inventory, not a permission.

Which source may be used where is decided in [rating-source-modes](../decisions/rating-source-modes.md). Which network is admitted is decided in [network-qualification](../decisions/network-qualification.md).

## Reads per rating family

A plain node answers questions about blocks, contracts, balances and events. It has **no index of addresses**: it cannot list the tokens, the NFTs or the first transaction of a wallet. Those reads need an indexed source, also when every node works.

A read that is only specified has a name like `erc20.balance_of`. [The input list](../data-contracts/chain-state-inputs.md) says which facts it gives, in which unit, and what happens when it is missing.

| Family | Read | Needs | Operation | Capability | Today |
|---|---|---|---|---|---|
| `wallet_score` | native balance | a node | `getBalanceAt` | `state_at_block` | production can read it through the chain reader, which is off by default |
| `wallet_score` | token list with amounts | an index | `indexTokenHoldings` | `index_token_discovery` | production can read it through the chain reader, which is off by default |
| `wallet_score` | wallet age (first transaction) | an index | `indexFirstTransaction` | `index_first_tx` | production can read it through the chain reader, which is off by default |
| `wallet_score` | lending positions | a node | `callAt` | `state_at_block` | production can read it through the chain reader, which is off by default |
| `lending` | positions, health factors and pool settings | a node | `callAt` | `state_at_block` | production can read it through the chain reader, which is off by default |
| `lending` | Morpho markets of a wallet (borrow events) | a node | `getLogs` | `logs` | production can read it through the chain reader, which is off by default |
| `alerts` | health factor before liquidation | a node | `callAt` | `state_at_block` | production can read it through the chain reader, which is off by default |
| `alerts` | Compound position | a node | `callAt` | `state_at_block` | production can read it through the chain reader, which is off by default |
| `alerts` | block to scan approvals up to | a node | `getHead` | `latest_block` | production can read it through the chain reader, which is off by default |
| `alerts` | new token approvals | a node | `getLogs` | `logs` | production can read it through the chain reader, which is off by default |
| `portfolio` | native balance | a node | `getBalanceAt` | `state_at_block` | production can read it through the chain reader, which is off by default |
| `portfolio` | token list with amounts | an index | `indexTokenHoldings` | `index_token_discovery` | production can read it through the chain reader, which is off by default |
| `portfolio` | NFT collections | an index | **none yet** |  | production reads it without the chain reader |
| `control_events` | newest block | a node | `getHead` | `latest_block` | production can read it through the chain reader, which is off by default |
| `control_events` | block by number, to notice a replaced block | a node | `getBlock` | `latest_block` | production can read it through the chain reader, which is off by default |
| `control_events` | role, upgrade, pause and oracle events | a node | `getLogs` | `logs` | production can read it through the chain reader, which is off by default |
| `control_events` | `proxy.beacon_implementation` (1 fact) | a node | `callAt` | `state_at_block` | specified, and no rating reads it |
| `control_events` | `proxy.eip1967_slots` (1 fact) | a node | `getStorageAt` | `state_at_block` | specified, and no rating reads it |
| `control_events` | `contract.code` (1 fact) | a node | `getCodeAt` | `state_at_block` | specified, and no rating reads it |
| `control_events` | `control.holder` (1 fact) | a node | `callAt` | `state_at_block` | specified, and no rating reads it |
| `control_events` | `multisig.threshold` (1 fact) | a node | `callAt` | `state_at_block` | specified, and no rating reads it |
| `control_events` | `timelock.delay` (1 fact) | a node | `callAt` | `state_at_block` | specified, and no rating reads it |
| `control_events` | `control.paused` (1 fact) | a node | `callAt` | `state_at_block` | specified, and no rating reads it |
| `ingest` | state of registered contracts at a final block | a node | `callAt` | `state_at_block` | production can read it through the chain reader, which is off by default |
| `ingest` | native balance of a named address at a final block | a node | `getBalanceAt` | `state_at_block` | production can read it through the chain reader, which is off by default |
| `ingest` | the reads that are only specified, listed below | a node | **none yet** |  | no code reads it yet |
| `ingest` | `stablecoin.freeze_authority` (1 fact) | a node | `callAt` | `state_at_block` | specified, and no rating reads it |
| `ingest` | `stablecoin.freeze_events` (1 fact) | a node | `getLogs` | `logs` | specified, and no rating reads it |
| `ingest` | `oracle.asset_source` (2 facts) | a node | `callAt` | `state_at_block` | specified, and no rating reads it |
| `ingest` | `control.pause_events` (1 fact) | a node | `getLogs` | `logs` | specified, and no rating reads it |
| `ingest` | `chain.finalized_head` (1 fact) | a node | `getHead` | `finalized_block` | specified, and no rating reads it |
| `ingest` | `chain.block_header` (2 facts) | a node | `getBlock` | `latest_block` | specified, and no rating reads it |
| `ingest` | `pool.v3_position` (1 fact) | a node | `callAt` | `state_at_block` | specified, and no rating reads it |
| `ingest` | `staking.withdrawal_queue` (2 facts) | a node | `callAt` | `state_at_block` | specified, and no rating reads it |
| `ingest` | `control.holder` (4 facts) | a node | `callAt` | `state_at_block` | specified, and no rating reads it |
| `ingest` | `staking.operators` (2 facts) | a node | `callAt` | `state_at_block` | specified, and no rating reads it |
| `ingest` | `nft.standard` (1 fact) | a node | `callAt` | `state_at_block` | specified, and no rating reads it |
| `ingest` | `token.transfer_events` (1 fact) | a node | `getLogs` | `logs` | specified, and no rating reads it |
| `ingest` | `nft.metadata` (1 fact) | a node | `callAt` | `state_at_block` | specified, and no rating reads it |
| `ingest` | `index.token_holdings` (1 fact) | an index | `indexTokenHoldings` | `index_token_discovery` | specified, and no rating reads it |
| `ingest` | `pool.v2_ownership` (1 fact) | a node | `callAt` | `state_at_block` | specified, and no rating reads it |
| `ingest` | `contract.code` (1 fact) | a node | `getCodeAt` | `state_at_block` | specified, and no rating reads it |
| `ingest` | `lending.reserve_state` (1 fact) | a node | `callAt` | `state_at_block` | specified, and no rating reads it |
| `ingest` | `lending.reserve_config` (1 fact) | a node | `callAt` | `state_at_block` | specified, and no rating reads it |
| `ingest` | `lending.reserve_deficit` (1 fact) | a node | `callAt` | `state_at_block` | specified, and no rating reads it |
| `ingest` | `pool.v3_ticks` (1 fact) | a node | `callAt` | `state_at_block` | specified, and no rating reads it |
| `ingest` | `pool.v3_liquidity_events` (1 fact) | a node | `getLogs` | `logs` | specified, and no rating reads it |
| `ingest` | `staking.total_pooled` (1 fact) | a node | `callAt` | `state_at_block` | specified, and no rating reads it |
| `look_through` | `erc20.balance_of` (3 facts) | a node | `callAt` | `state_at_block` | specified, and no rating reads it |
| `look_through` | `vault.share_rate` (1 fact) | a node | `callAt` | `state_at_block` | specified, and no rating reads it |
| `look_through` | `morpho.market` (1 fact) | a node | `callAt` | `state_at_block` | specified, and no rating reads it |
| `look_through` | `morpho.market_params` (1 fact) | a node | `callAt` | `state_at_block` | specified, and no rating reads it |
| `look_through` | `morpho.position` (1 fact) | a node | `callAt` | `state_at_block` | specified, and no rating reads it |
| `look_through` | `vault.withdraw_queue` (1 fact) | a node | `callAt` | `state_at_block` | specified, and no rating reads it |
| `look_through` | `vault.market_config` (1 fact) | a node | `callAt` | `state_at_block` | specified, and no rating reads it |
| `look_through` | `erc20.total_supply` (1 fact) | a node | `callAt` | `state_at_block` | specified, and no rating reads it |
| `look_through` | `morpho.oracle_price` (1 fact) | a node | `callAt` | `state_at_block` | specified, and no rating reads it |
| `look_through` | `morpho.market_events` (1 fact) | a node | `getLogs` | `logs` | specified, and no rating reads it |
| `treasury` | `erc20.balance_of` (1 fact) | a node | `callAt` | `state_at_block` | specified, and no rating reads it |
| `treasury` | `native.balance` (1 fact) | a node | `getBalanceAt` | `state_at_block` | specified, and no rating reads it |
| `treasury` | `token.transfer_events` (1 fact) | a node | `getLogs` | `logs` | specified, and no rating reads it |
| `treasury` | `index.transfers` (1 fact) | an index | `indexTransfers` | `index_transfer_history` | specified, and no rating reads it |
| `protocol_score` | age of a contract (first transaction) | an index | `indexFirstTransaction` | `index_first_tx` | production reads it without the chain reader |
| `protocol_score` | whether the source code is verified | an explorer | **none yet** |  | production reads it without the chain reader |
| `gas` | gas price | a node | `getFeeData` | `latest_block` | production can read it through the chain reader, which is off by default |
| `lending_pilot` | contiguous blocks | a node | `getBlock` | `latest_block` | only tests and the pilot tools use it |
| `lending_pilot` | position and liquidation events | a node | `getLogs` | `logs` | only tests and the pilot tools use it |

## Finality and fallback per family

- **interactive:** reads the newest block, and says so.
- **policy_depth:** reads up to a block that the chain's finality rule calls deep enough.
- **published:** reads final blocks only. It is refused on a chain without an approved rule.

| Family | Read class | When a read fails | Issues |
|---|---|---|---|
| `wallet_score` | interactive | The present path answers and is named as the source. An input that nobody could read makes the score unavailable; it is never zero. | [#1719](https://github.com/DeFiScoring/website/issues/1719) |
| `lending` | interactive | The present path answers and is named as the source. A position that nobody could read is marked as failed, never as no debt. | [#1718](https://github.com/DeFiScoring/website/issues/1718) |
| `alerts` | policy_depth | The present path scans up to the newest block. A failed range leaves the cursor where it was. | [#1720](https://github.com/DeFiScoring/website/issues/1720) |
| `portfolio` | interactive | The present path answers. A chain that nobody could read is named as missing. | [#1722](https://github.com/DeFiScoring/website/issues/1722) |
| `control_events` | interactive | None. A source failure leaves the cursor unchanged and is never read as no events. | [#508](https://github.com/DeFiScoring/website/issues/508) |
| `ingest` | published | None. A failed read is unavailable, and nothing is stored. | [#144](https://github.com/DeFiScoring/website/issues/144), [#1721](https://github.com/DeFiScoring/website/issues/1721) |
| `look_through` | not decided | not decided | [#1721](https://github.com/DeFiScoring/website/issues/1721) |
| `treasury` | not decided | not decided | [#1721](https://github.com/DeFiScoring/website/issues/1721) |
| `protocol_score` | not decided | None today: an explorer failure leaves the input out. | [#1721](https://github.com/DeFiScoring/website/issues/1721) |
| `gas` | interactive | A missing fee is null with an error, never zero. | [#1722](https://github.com/DeFiScoring/website/issues/1722) |
| `lending_pilot` | published | None. The strict mode has one kind of source and refuses every other. | [#712](https://github.com/DeFiScoring/website/issues/712), [#787](https://github.com/DeFiScoring/website/issues/787) |

## What each chain still lacks in production

From the seeded registry in `migrations/`. Production has only some of these migrations ([#82](https://github.com/DeFiScoring/website/issues/82)).

| Chain | Strict admission | Missing before a node can answer |
|---|---|---|
| ethereum | candidate-only | genesis hash in the registry; its approved finality rule in the registry; a node in the registry; an endpoint with verified state reads; an active routing revision |
| optimism | blocked | genesis hash in the registry; an approved finality rule; a node in the registry; an endpoint with verified state reads; an active routing revision |
| arbitrum | blocked | genesis hash in the registry; an approved finality rule; a node in the registry; an endpoint with verified state reads; an active routing revision |
| base | blocked | genesis hash in the registry; an approved finality rule; a node in the registry; an endpoint with verified state reads; an active routing revision |
| polygon | blocked | genesis hash in the registry; an approved finality rule; a node in the registry; an endpoint with verified state reads; an active routing revision |
| bnb | blocked | genesis hash in the registry; an approved finality rule; a node in the registry; an endpoint with verified state reads; an active routing revision |
| avalanche | blocked | genesis hash in the registry; an approved finality rule; a node in the registry; an endpoint with verified state reads; an active routing revision |
| gnosis | blocked | genesis hash in the registry; an approved finality rule; a node in the registry; an endpoint with verified state reads; an active routing revision |
| linea | blocked | genesis hash in the registry; an approved finality rule; a node in the registry; an endpoint with verified state reads; an active routing revision |
| scroll | blocked | genesis hash in the registry; an approved finality rule; a node in the registry; an endpoint with verified state reads; an active routing revision |
| zksync | no decision | genesis hash in the registry; an approved finality rule; a node in the registry; an endpoint with verified state reads; an active routing revision |

Strict admission counts for `lending_pilot` only.

## Readiness per family and chain

The five answers are separate. None follows from another.

| Family | Chain | Implemented | Tested against the simulator | Independently reviewed | Verified on a real node | Approved for publication |
|---|---|---|---|---|---|---|
| `wallet_score` | ethereum, optimism, arbitrum, base, polygon | yes | no | no | no | no |
| `wallet_score` | bnb, avalanche, gnosis, linea, scroll, zksync | no | no | no | no | no |
| `lending` | ethereum | yes | yes | no | no | no |
| `lending` | optimism, arbitrum, base, polygon | yes | 1 of 2 reads | no | no | no |
| `lending` | bnb, avalanche, gnosis, linea, scroll, zksync | no | no | no | no | no |
| `alerts` | ethereum | yes | no | no | no | no |
| `alerts` | optimism, arbitrum, base, polygon | 2 of 4 reads | no | no | no | no |
| `alerts` | bnb, avalanche, gnosis, linea, scroll, zksync | no | no | no | no | no |
| `portfolio` | ethereum, optimism, arbitrum, base, polygon | 2 of 3 reads | no | no | no | no |
| `portfolio` | bnb, avalanche, gnosis, linea, scroll, zksync | no | no | no | no | no |
| `control_events` | ethereum | yes | no | no | no | yes |
| `control_events` | optimism, arbitrum, base, polygon, bnb, avalanche, gnosis, linea, scroll, zksync | no | no | no | no | no |
| `ingest` | ethereum | 2 of 3 reads | no | no | no | no |
| `ingest` | optimism, arbitrum, base, polygon, bnb, avalanche, gnosis, linea, scroll, zksync | no | no | no | no | no |
| `look_through` | all 11 | no | no | no | no | no |
| `treasury` | all 11 | no | no | no | no | no |
| `protocol_score` | all 11 | no | no | no | no | no |
| `gas` | all 11 | no | no | no | no | no |
| `lending_pilot` | all 11 | no | no | no | no | no |

A family counts as implemented on a chain only where the source record proposes a source for it. The code for `gas` can use the reader, and the record gives it no source on any chain.

Suites with the simulator results. A suite that `npm test` does not run yet (lane `deferred` in `test/manifest.json`) gives no result here.

- `chain-reader`: lending `callAt` (ethereum, optimism, arbitrum, base, polygon); lending `getLogs` (ethereum)

## What the owner and the operator have to do

Each action says what it needs first. Nothing here is done by merging code.

### 1. Name the endpoints and set their addresses

**Who:** infrastructure operator. **Why:** Without an endpoint every read uses the present path.

- For each tier-1 chain, name the node, where it runs (own machine, private server or a provider) and who can restore it.
- Set its address as a Worker secret named `RPC_URL_` plus the chain number. Do not put the address in the repository, an issue or a chat.
- **This changes production at once, without any reader switch:** the present path already uses these addresses as a fallback, and as its first source once #1753 is merged. So set one only for a node that may already answer users.
- Record where it runs in the registry. Otherwise the reader takes an own node for a third-party one.

**Needs first:** The migrations of #82 are in production, and the enrollment routes of #214 exist. [#82](https://github.com/DeFiScoring/website/issues/82), [#214](https://github.com/DeFiScoring/website/issues/214)

### 2. Record the identity of each network

**Who:** infrastructure operator, checked by a second person. **Why:** No endpoint can be routed while the expected genesis hash is empty, and it is empty for every seeded chain.

- Take the genesis hash of each tier-1 chain from two sources that do not depend on each other.
- Record both sources on #214. The value goes into the registry through the enrollment route, never by hand in the database.

**Needs first:** The first action. [#214](https://github.com/DeFiScoring/website/issues/214)

### 3. Decide which source may feed which rating

**Who:** owner. **Why:** While the record is only proposed, the reader compares and never serves, whatever the switch says.

- Answer the five questions in docs/decisions/rating-source-modes.md.
- Question 1 asks about managed providers. Alchemy was removed (#1753), so the answer now covers Moralis and Etherscan only.
- Approve rows one family at a time. On the tier-1 chains, wallet score, lending, alerts and portfolio have a reader.
- Gas also has a reader, but the record gives it no source on any chain. Say whether it may have one.

**Needs first:** Nothing. It can be decided now. [#1715](https://github.com/DeFiScoring/website/issues/1715), [#1753](https://github.com/DeFiScoring/website/issues/1753)

### 4. Decide who answers when an index read fails

**Who:** owner. **Why:** A node cannot list the tokens of a wallet or its first transaction. Without Alchemy each of these reads has one source in the chain reader, so it cannot route them.

- Answer A, B or C in docs/decisions/index-read-fallback.md. Recommended: A, one source, and unknown when it fails.

**Needs first:** Nothing. It can be decided now. [#1717](https://github.com/DeFiScoring/website/issues/1717), [#1753](https://github.com/DeFiScoring/website/issues/1753)

### 5. Decide the final block for the chains other than Ethereum

**Who:** owner. **Why:** Only Ethereum has an approved rule (D07). Every other chain publishes nothing from a node until it has one.

- Answer the question in the addendum on #208: draft depths for comparisons and alert scans, or Ethereum only.

**Needs first:** Nothing. It can be decided now. [#208](https://github.com/DeFiScoring/website/issues/208)

### 6. Qualify one real endpoint in comparison mode

**Who:** infrastructure operator. **Why:** Every result so far comes from a simulator. That shows the code, not a node.

- Start with one chain and one family: Ethereum and lending, with `CHAIN_READER_MODE` set to `shadow`. Users see no change.
- Check first that the plan allows the number of database statements and requests in docs/data-contracts/chain-reader.md.
- Keep the log lines of a week. Every pair of contract function and chain must appear with `match: true`.
- Hand the result to somebody who did not build the reader, and record the review in this file.

**Needs first:** The first two actions. Comparing serves nothing, so it does not wait for the decisions. [#1718](https://github.com/DeFiScoring/website/issues/1718), [#215](https://github.com/DeFiScoring/website/issues/215)

## Chain reads outside the ratings

- `worker/handlers/contract-review.js`: contract source code from an explorer; not a rating input.
- `worker/handlers/exposure.js`: transfer history of an address, for the approvals page (#1722).
- `worker/handlers/onchain.js`: older wallet page: transfer history from an explorer; its token balances can use the reader, as family portfolio (#1722).
- `worker/handlers/onchain-snapshot.js`: older wallet page: native balance, transaction count and newest block; all can use the reader, as family portfolio (#1722).
- `worker/lib/auth.js`: sign-in with a contract wallet.

Networks without a registry row are not in this page: Solana, Sui, Aptos, Bitcoin, Cosmos Hub, TON, TRON, Hyperliquid, Plasma, Monad, X Layer, Mantle, Unichain, Stellar, XRP Ledger.
