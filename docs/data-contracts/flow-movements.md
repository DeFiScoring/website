# Chain records to portfolio movements (#849)

Module: `worker/lib/flow-movements.js`, schema `flow-movements/1`. Suite: `test/flow-movements.mjs`.
It is pure and nothing deployed uses it yet.

`movementsFrom()` takes the records of whole transactions and gives the movements that `reconcile()` in
`flow-reconcile.js` reads. It says **what** moved. It never guesses **why**.

## Input

One record per transaction:

| Field | Meaning |
|---|---|
| `chain`, `hash`, `block: { number, hash }` | Identity, and the block the record was read at |
| `from`, `to`, `created`, `value` | The transaction itself. `created` is the new contract when `to` is null. `value` is in base units |
| `fee` | What the sender paid, in base units of the native asset. On a rollup it includes the cost of the parent chain. Null when it is not known |
| `status` | `ok` or `failed` |
| `logs`, `logs_complete` | Rows as `getLogs` returns them. `logs_complete: true` means the whole receipt, not a filtered read |
| `trace` | `{ complete: true, calls: [{ path, type, from, to, value, reverted? }] }`, or null |

Beside them: the members of the book, verified `assets`, verified swap `venues`, and `purposes` and `arrivals` with
the evidence for each.

## Output

Each movement has `chain`, `tx_hash`, `event_index`, `kind`, `from`, `to`, `asset_id`, `amount`, `block` and
`evidence_revision`. The evidence revision is a digest of everything that was read for the transaction.

`gaps` lists each case that could not be settled, as `{ ref, reason }`.

**Event index.** An event keeps its log index. What has no log gets a fixed number far above any log index: the fee
10^12, the transaction value 10^12 + 1, and inner calls from 10^12 + 2 in call order.

## Rules

| Case | Result |
|---|---|
| The trace is missing, incomplete, has a gap or belongs to another transaction | Every movement of the transaction except the fee gets `traced: false`. `reconcile()` keeps it out of all totals. Value moved inside a call leaves no event, so without the trace nobody knows whether the events are the whole story |
| The logs are filtered, removed, belong to another block or transaction, or have a hole in their numbers | The same |
| A transfer of a verified token cannot be read | The same. It moved an unknown amount |
| A call in the trace comes from a contract that was not running | The same |
| A failed transaction | Only the fee moved. No trace is needed |
| A reverted call | It moves nothing, and neither does anything below it |
| A delegate call, static call or callcode | It moves nothing |
| The token is not verified, or the amount or fee is not stated | The movement has no amount and is quarantined. It is never 0 |
| More than 18 decimals are needed | Refused, not rounded |
| A token takes a fee on transfer, or it is not known whether it does | What arrived needs evidence. Until then the movement is not counted. Only `takes_fee: false` means that there is no fee |
| One transaction in two competing blocks | Neither is taken. The caller replays each branch on its own |
| A transfer to or from a verified venue that emitted only its swap event (and events named as neutral) | A `swap_leg`. The route is the transaction |
| A router holds a token between two venues | That stop is no leg, so a venue input is not counted twice |
| A member also pays or gets the native asset in the transaction of a swap | The swap is left open. Which part belongs to it is not known, and without it the swap amount would be too low |
| A purpose (deposit, withdrawal or repayment) | Used only with an `evidence_ref` |

## Still waiting for an admitted source

- **Three reads that the chain interface does not have yet:** the transaction, its receipt, and its call trace.
  `getLogs` exists, but a filtered log read is not a whole receipt. The RPC adapter may already send
  `eth_getTransactionReceipt`; it has no typed operation for it, and no trace method is allowed.
- **Our own nodes** must be able to answer traces, and the source must be admitted for this use.
- **Verified lists** of assets (with tokens that take a fee marked) and of swap venues with their events.

## Known limits

- A member who pays a router, not the pool, is left unresolved. The reason names the missing member input.
- Wrapping a native asset often emits no transfer event. The native side is seen; the wrapped side is not.
- Value that reaches a wallet without a transaction (validator withdrawals, block rewards) is not covered.
- An NFT transfer is listed in `gaps` and is no amount.
