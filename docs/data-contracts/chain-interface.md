# Contract: read-only chain-source interface (#205)

Code: `worker/lib/chain/interface.js` (operations, errors, envelope,
`defineAdapter`), `worker/lib/chain/router.js` · Kit: `test/chain-conformance.mjs`

## Operations (closed set)

| Operation | Request | Value | Registry capability |
|---|---|---|---|
| `identifyNetwork` | `{}` | `{ networkId, genesisHash }` | `latest_block` |
| `getHead` | `{ tag: "latest" \| "finalized" }` | `{ number, hash }` | `latest_block` / `finalized_block` |
| `getBlock` | `{ block }` or `{ blockHash }` | `{ number, hash, parentHash, timestamp }`, and `raw` where the source gives its own header | `latest_block` |
| `callAt` | `{ to, data, block \| blockHash }` | opaque string | `state_at_block` |
| `getBalanceAt` | `{ address, block \| blockHash }` | decimal string | `state_at_block` |
| `getNonceAt` | `{ address, block \| blockHash }` | integer | `state_at_block` |
| `getCodeAt` | `{ address, block \| blockHash }` | `{ code }` or `{ none: true }` | `state_at_block` |
| `getStorageAt` | `{ address, slot, block \| blockHash }` | opaque string: one whole word | `state_at_block` |
| `getLogs` | `{ fromBlock, toBlock, address?, topics? }` | `[{ blockNumber, blockHash, logIndex, transactionHash?, … }]` | `logs` |
| `getBlockTransactions` | `{ block }` or `{ blockHash }` | transaction hashes, in order | `bodies` |
| `getTransaction` | `{ hash }` | `{ hash, blockNumber, blockHash, transactionIndex, from, to, value, nonce, gasLimit, input, raw }` | `transactions` |
| `getReceipt` | `{ hash }` | `{ transactionHash, blockNumber, blockHash, transactionIndex, from, to, contractAddress, status, gasUsed, cumulativeGasUsed, effectiveGasPrice, logs, raw }` | `receipts` |
| `getFeeData` | `{}` | `{ gasPrice, maxPriorityFeePerGas }`, decimal strings; the second is null when the source does not have it | `latest_block` |
| `indexTokenHoldings` | `{ address }` | `[{ token, amount }]` | `index_token_discovery` |
| `indexTransfers` | `{ address }` | `[…]` | `index_transfer_history` |
| `indexFirstTransaction` | `{ address }` | `{ blockNumber, timestamp }` or `{ none: true }` | `index_first_tx` |

`topics` filters events by position, as a node does: up to four opaque strings,
null where any value fits, or a list where any of its values fits. The HTTPS adapter takes only 32-byte values. An answer that holds an event
outside the filter is refused as `malformed`, from every adapter.

There is no send, sign, mempool, debug or admin operation, and `defineAdapter`
throws at load time when an adapter declares one. A read with `archive: true`
also needs the `archive` capability, from `earliest_block` onwards.

Boundary types are chain-agnostic. Block numbers are safe integers, amounts are
decimal strings, and hashes, addresses and data are opaque strings.

## Envelope

```
{ ok: true,  value, block: { number, hash }, finality: latest|finalized|at_block, endpointId, observedAt, attemptId }
{ ok: false, error: { code, detail }, endpointId, observedAt, attemptId }
```

Errors come from a closed set: `unsupported`, `unavailable`, `rate_limited`,
`wrong_network`, `range_too_large`, `timeout` and `malformed`. Every pinned
operation names its block. A value that does not match its type, an unpinned
result or a raw exception becomes an error, so **an unknown value is never 0,
[] or null**. The fields are provisional until the evidence taxonomy (#194)
lands, and they include what its `chain_state` and `chain_index` types need.

## Routing

The router selects endpoints that `provider-registry.js` finds routable for the
operation's capability: verified, identity-checked, carrying traffic, and not a
simulator in production. It uses the registry's deterministic order and skips
unhealthy endpoints (#209). It falls back only on `unavailable`,
`rate_limited` and `timeout`, and only to endpoints verified for the same
capability. A `wrong_network` answer is reported for quarantine and the read
moves on. Results carry `routing.outcome` (`served_by_primary`,
`served_by_fallback`, `no_eligible_endpoint` or `all_failed`) and every attempt.

## Conformance

`runConformance({ name, adapter, fixture, failing })` from
`test/chain-conformance.mjs` is the one kit every adapter runs unchanged:
managed (#1717), simulator (#206), scoped HTTPS (#212) and
connector (#213).

## Not in this slice

The [managed-provider adapter](managed-adapter.md) has no contract read at a block
until a recorded answer (#199) shows that the provider respects the block.
Ratings reach these adapters through the [chain reader](chain-reader.md), which
is off by default.

## Transactions and receipts (#1874)

- **`raw` is the node's own record, unchanged.** The other fields are the typed form, and scoring reads only those.
- **Unknown is not absent.** A node answers `null` for a transaction it does not know, and also for one it has
  deleted. Both are `unavailable` (`not_found`). One that is not mined yet is `unavailable` (`pending`).
- **The place is checked.** The block must be the canonical one, and its own list must name the transaction at
  that index.
- **Events are checked** against the receipt's own bloom filter and numbering. This finds a wrong address
  or topic, and a hole between two events. One receipt alone does not show:
  - changed `data`, because the filter does not cover it;
  - a missing first or last event whose address and topics all occur in the events that are left.

  All receipts of a block together show more: their event numbers start at 0 without a hole, and the `receiptsRoot` of
  the block header covers the events whole.
- **`checkReceipts(block, receipts)`** in `worker/lib/chain/receipts-root.js` makes that check, with the block from
  `getBlock` and a receipt for each of its transactions. It sends nothing. It also compares the order, the event numbers
  and the gas. Three limits:
  - `from`, `to`, `contractAddress` and `effectiveGasPrice` are not under the root, so they stay the source's word.
  - The block's own hash is not computed. A source that makes up the header too is found only by a second source.
  - It knows Ethereum's receipt types 0 to 4. Another type is `unsupported`. Other networks have other rules.
- **`status` is `null`** for a receipt from before the Byzantium fork. It recorded no result then.
- **Not routable yet.** The registry table allows eight capability names, and `bodies`, `transactions` and `receipts`
  are not among them. A router finds no eligible endpoint for these reads until a later migration adds the names.
- Receipts of other networks can follow other rules. Each network needs its own check with real answers
  (#1877, #1878).
