# Managed provider adapter (#1717)

`worker/lib/chain/adapters/managed.js` puts Etherscan v2 and Moralis behind the
typed read-only interface ([chain-interface](chain-interface.md)). They answer
what a node cannot: which tokens an address holds, and its first transaction.
A chain node keeps no index of an address.

There is no adapter for Alchemy. The owner chose own nodes in its place
(#1753), and that decision is newer than the text of #1717.

## What each provider answers

| Operation | Etherscan | Moralis |
|---|---|---|
| `identifyNetwork` | yes, by the genesis block | `unsupported` |
| `getHead` | `latest` only | `unsupported` |
| `getBlock` | by number only | `unsupported` |
| `getFeeData` | the gas price only | `unsupported` |
| `indexFirstTransaction` | yes | `unsupported` |
| `indexTokenHoldings` | `unsupported` | yes |
| `callAt`, `getBalanceAt`, `getNonceAt`, `getCodeAt`, `getStorageAt`, `getLogs`, `indexTransfers` | `unsupported` | `unsupported` |

`callAt` stays out for Etherscan because no recorded answer shows that the
explorer reads the block it is asked for and not the head. A real answer that
proves it is needed first (#199); a synthetic one cannot.

## What an answer says

- An index answer names the head read just before it, with finality `latest`.
  It does **not** say that the index had reached that block.
- Moralis names no block, so its adapter takes a `head` function. The chain
  reader passes its own routed `getHead`. Without a head there is no answer.
- Token amounts are decimal strings in base units. `symbol`, `name`, `logo` and
  `decimals` come along; `decimals` is `null` when it is not given.
- Tokens with a balance of zero are left out. Spam is **not** filtered and
  missing decimals are not read: that stays with the caller.
- A first transaction above that head is refused: it was mined after the head was read.
- One row that cannot be read, or a token listed twice, fails the whole list.
- An address without transactions is `{ none: true }`. Any failure is an error.

## Errors

| Provider | Code |
|---|---|
| "Max rate limit reached", daily limit, HTTP 429 | `rate_limited` (retryable) |
| The plan leaves the chain out | `unsupported` |
| No key set | `unavailable`, and no request is made |
| Wrong key, other HTTP errors, a spent scoring budget | `unavailable` |
| Another genesis block than the registry's | `wrong_network` |
| No answer in 10 seconds | `timeout` |
| An answer of another shape | `malformed` |

The detail is a short code. A provider's own text is never passed on, because it
can hold a URL or a key.

## Allowance

`fetch` sends every request, so a caller with an allowance counts them. The chain
reader hands over its own. Without one, the scoring budget counts as before.

## In the chain reader

The reader builds this adapter for an endpoint of kind `managed` whose provider
is `etherscan` or `moralis`, when the endpoint takes traffic, the source record
allows `managed_provider`, and the credential enrolled for the endpoint is the
key the request would be sent with. A read of class `published` never gets one.

The wallet score calls both index reads through the reader (#1719). The reader is
off by default.

## Open before it can serve

- **A second source.** A routing revision needs two endpoints. Without Alchemy
  each index read has one provider, so no revision can be made (`no_fallback`).
  This needs a second source or a decision by the owner. The options are in
  [index-read-fallback](../decisions/index-read-fallback.md).
- **Completeness of the token list.** The code takes the list that
  `getErc20Balances` takes today. Whether the provider cuts it short for an
  address with very many tokens has not been checked against the live service.
- **Real answers.** The tests use synthetic payloads. They show that the adapter
  agrees with the present code, not that a live provider answers so.

## Request limits

The chain reader gives the adapter `acquire`, which holds every request to the limits of its registry row (#212). A spent
limit is `rate_limited` with the reason (`rate_exhausted`, `concurrency_exhausted`, `daily_ceiling`), and nothing is sent.
A request holds its slot until its whole answer was read, and gives it up at the time limit. A slot that comes after the
time limit is given back and nothing is sent.
Each chain has its own row, but a provider has one key for all of them: the limits do not add up over chains.
