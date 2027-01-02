# Proposed Chain History contract (#1873)

**No service exists.** There is no host, key, node, price or start date, and no
chain is promised. This folder says how such a service would have to answer, so
that the parts of [#1871](https://github.com/DeFiScoring/website/issues/1871)
can be built against one text. Every value in it is invented.

It is separate from `/api/*`, `/api/v1` and [`/v2`](../v2/README.md). Those do
not change, and their keys and limits give no right to this one.

| File | What it holds |
|---|---|
| `openapi.json` | The REST paths, the JSON-RPC path and all schemas |
| `rpc-methods.json` | The JSON-RPC methods, their parameters, and what is left out and why |
| `errors.json` | Each error code with a real REST and JSON-RPC answer. Shared by all parts |
| `examples.json` | Ten requests with answers for each of the five chains |
| `client.mjs` | A client to copy: fetch a receipt, page through transfers |

The JSON files are generated. Edit `scripts/chain-history-spec.mjs`, then run
`node scripts/chain-history-contract.mjs`. `--check` fails if a file is stale.
The answers come from `test/fixtures/chain-history/service.mjs`, which runs
offline. `test/chain-history-contract.mjs` checks all of it.

## Chains

1 Ethereum, 10 OP Mainnet, 8453 Base, 42161 Arbitrum One, 137 Polygon PoS. The
path holds the EIP-155 number. Each answer also gives `caip2`, such as
`eip155:10`. Another chain is `chain_not_supported`.

## Two notations

- **REST:** whole numbers are decimal strings, exact at any size. Amounts are in
  the smallest unit. Nothing is a JavaScript number.
- **JSON-RPC:** canonical hex as the chains use it. Zero is `0x0`, and `0x`,
  `0x00` and `null` are not numbers. The request id comes back as it was sent.

## What every answer says about itself

- `checkpoint`: the final block that bounds the answer, with its hash. Nothing
  above it is served. `latest`, `safe` and `pending` are refused by name.
- `finality`: how finality was decided, in the terms of
  [finality-and-checkpoints](../../data-contracts/finality-and-checkpoints.md).
  The values in the examples are samples. No policy is approved by this text.
- `generation`: changes when stored history is replaced.
- `observed_at`, `request_id` and `usage`.

JSON-RPC has no room for these in the body. The headers `X-History-Checkpoint`,
`X-History-Generation` and `X-History-Units` carry them.

## Coverage

`GET /v1/chains/{id}/coverage` lists ranges for each method: headers, bodies,
transactions, receipts, logs, state and each kind of transfer. Both ends of a
range are included. Ranges and gaps together fill 0 to the checkpoint.

- One method never vouches for another. Headers from block 0 say nothing about
  receipts. An answer needs every method that it carries: a block needs headers
  and bodies, a block with whole transactions also transactions, and a receipt
  also logs. That something does not exist needs headers and bodies for a block,
  transactions for a transaction and receipts for a receipt, each over the whole history.
- A range needs every block checked against an independent source. One probe or
  a sample is not enough. Nothing measured means `none`.
- **Stored but not checked is a gap too,** with the reason `not_checked`. Such a
  block is not served, and nothing in it is called absent. This is the strict
  default. Whether unchecked history may be served with a mark is open for the
  owner.
- Not covered at all: internal calls, movements that only a trace shows, bridge
  matching and prices.

## Five answers that must not be mixed up

| Situation | REST | JSON-RPC |
|---|---|---|
| It does not exist, and the whole history was searched | 200, `data` null, `absence.searched` | `result` null |
| Nothing happened in a covered range | 200, empty list, `page.searched` and no `next_cursor` | empty list |
| Part of it is not covered | 422 `history_unavailable`, with the gaps in `missing` | error -32002 |
| It is above the checkpoint | 409 `height_not_final` | error -32020 |
| A reorganization replaced the block | | error -32023 `not_canonical` |
| Too many requests | 429 `rate_limited`, with `Retry-After` | error -32005 |

An unknown answer is never `null`, `0` or an empty list. A receipt from before
Ethereum had a status field gives `status` null with its reason, not success. `effective_gas_price` is null
when the node did not report it; JSON-RPC then leaves the field out.

## Log filters

The same rules hold on both transports. A range needs both ends and holds at
most 2,000 blocks; JSON-RPC takes a block hash instead. An address or a first
topic is required. A topic position is one value, a list of up to 10 (any of
them), or open. Addresses and hashes may use any letter case; answers are in
lower case. An empty list is refused and does not mean "any". An unknown key
is refused before any source is asked.

## Pages

- The order is block, transaction, log, then place within the log.
- All pages of one query are read at the checkpoint of the first page, also when
  new blocks become final meanwhile.
- A cursor belongs to one query, chain, generation, checkpoint and project. It lives
  15 minutes from the first page, and a later page does not extend that.
- **`next_cursor` null is the end, and nothing else is.** One request may examine
  only so much, so a page can be short or empty while more follows. Then it has a
  cursor and `searched` is null. The last page names the range that all pages
  together have searched.
- After `generation_replaced` or `cursor_expired` the cursor is of no use. Start
  without one.

Transfers: a transfer to oneself is one entry. A mint comes from the zero
address. An entry with amount 0 is kept. A failed transaction moves nothing.

## Batches and counting

A batch holds at most 20 members. Each is answered and counted by itself, in the
order of the request. A refused member counts 0. A member without an id gets no
answer, so it is not run and counts 0. A batch over the limit runs nothing.

Only an answer counts, and an empty page or a proven absence is an answer. Each
page is one call, also a short one. A refusal is never charged. `eth_chainId` asks no source and is free.
`quote.price` is null because no tariff is approved.

**Repeating a paid request:** send an `Idempotency-Key` of your own, up to 64
letters, digits and `_ . : -`. The same request under the same key is charged
once, also when its answer got lost. In a batch each member is charged by itself
under that one key, and a changed batch is a conflict. Free repeats end after a
number and a time that the tariff sets. Name both ends of a range and a fixed
height, so that the repeat asks for the same answer.

**`usage` in a refusal** has three forms:

| `usage` | Means |
|---|---|
| `charged: false` | Nothing was charged for this |
| `charged: true` | The same key was charged before, and this repeat was refused. It costs nothing more |
| null | Nobody could confirm whether it was charged. Repeat with the same key: it is not charged twice |

If a permission ends before the answer is sent, the charge is given back. That
key is then used up (`repeat_ended`), and the next try needs a new one.

## Open

- The limits in `x-limits` are proposals. None comes from a measurement.
- `eth_call` and `eth_getProof` are left out. `rpc-methods.json` has the reasons.
- Keys, rights and billing belong to #1872, #1881 and #1882. Their refusals have
  codes here, and their rules do not.
- The service, its host and its start need the owner's decision.
