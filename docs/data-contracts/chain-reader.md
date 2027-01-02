# Runtime chain reader (#212)

Code: `worker/lib/chain/reader.js` · Test: `test/chain-reader.mjs` ·
Record: [rating-source-modes](../decisions/rating-source-modes.md) (#115)

The reader is the one place that puts the provider registry (#204), the active
routing revision (#258), egress (#210) and the endpoint adapters (#212)
together, so that a rating can read a chain through the router. **It is off by
default**, and no variable for it is set in `wrangler.jsonc`.

## Switches

Three plain Worker variables, read from `env`:

| Variable | Values | Absent |
|---|---|---|
| `CHAIN_READER_MODE` | `off`, `shadow`, `on`. Any other value is `off` | `off` |
| `CHAIN_READER_FAMILIES` | comma list of families of the record | no family |
| `CHAIN_READER_CHAINS` | comma list of `worker/lib/chains.js` ids | no chain |

The record caps them. A family and chain whose cell permits no source stays
off. `on` also needs the record's `status` to be `approved`, the row's
`approved` to be true, and a source that may be published. Until then `on` runs
as `shadow`, with the reason `record_not_approved` or `shadow_only`.

`chainReader()` answers `{ mode: "off", reason }` in all other cases:
`flag_off`, `unknown_mode`, `family_not_listed`, `no_chain_listed`,
`not_permitted`, `environment_unset` and `no_database` without a database read;
`migration_not_applied` (the registry or routing tables are missing),
`registry_unavailable` and `registry_timeout` after one.

## Modes

- **shadow.** The caller gets the legacy value. The routed reads start only in
  `settle()`, once the whole legacy answer is ready, so they take no connection
  or subrequest from it. All of them together have one bound. Each comparison
  writes one `chain_reader_shadow` line: `match`, `endpoint_id`, `latency_ms`,
  or a `reason`. The two reads happen at different blocks, so a value that moves
  with each block (accrued interest, a price) can differ without a fault.
  **One request compares only a sample.** The limits below leave most reads of a
  five-chain request out, and `chain_reader_shadow_skipped` counts them. The
  order is random, so over many requests each read is compared. A log without a
  mismatch is evidence only for the pairs of selector (`label`) and chain that
  appear in it with `match: true`: check that every pair is there, often enough,
  before a chain goes to `on`. A setting that the present path takes from its
  cache is not read, so it is not compared in that request.
  A batch takes one read per call, so a wallet with many liquidity positions
  (up to 20 are read) often ends in `read_limit` there: use wallets with few.
- **on.** The routed value is used. On any failure the legacy value is used and
  the reason is kept and logged once per chain. A batch is routed whole or
  legacy whole.

| Bound (`READER_LIMITS`) | Value |
|---|---|
| Registry load, before the first read | 500 ms |
| All shadow reads of a request | 1,000 ms and 24 reads |
| One routed read, `on` | 2,500 ms |
| All routed reads of a request, `on` | 8,000 ms and 300 reads |

A bound ends the requests too. At the limit every request that the read started
is aborted, no further one is sent, and its slot under the endpoint's
concurrency limit is free again. The same holds for reads still under way when
`settle()` returns.

After a timeout, a wrong network, a replaced block or a missing route, the chain
is not tried again in that request.

**One block for all routed answers.** The first read of a chain takes the newest
block, or for `readClass: "published"` the block that the chain's approved
[finality rule](finality-and-checkpoints.md) names. No rule is stored yet, so a
published read is refused on every chain (`no_policy`, `policy_draft`,
`policy_suspended`, `policy_of_another_chain`). Every answer must come from the block with that number *and that hash*. When
a reorg replaces the block, or another endpoint is on another fork, the answer
is refused with `block_replaced` and the legacy value is used.

Reasons for a legacy value: `no_routable_endpoint`, `no_routing_revision`,
`registry_state_stale`, `timeout`, `time_limit`, `read_limit`, `reader_error`,
`empty_answer` (a contract read that returned `0x`), `block_replaced`, and the adapter codes of the [interface](chain-interface.md) (`unavailable`,
`rate_limited`, `wrong_network`, `malformed`, …).

Logs hold the family, the chain, a function selector, an endpoint id and codes.
They never hold a wallet, call data, an answer, a URL or a credential.

A request over all eleven chains (`/api/defi` without a filter, `/api/wallet-score?tier=all`) stays
inside `maxReads` in the fixture world: `test/chain-reader-tier2.mjs` prints the numbers. The record
of [rating source modes](../decisions/rating-source-modes.json) gives the six tier-2 chains no
source, so they stay on the present path even when `CHAIN_READER_CHAINS` lists them.

## What can answer

An endpoint is asked only when all of these hold: it is routable in the
registry, the active revision for `ENVIRONMENT × chain × capability × family`
names it (the family is the revision's `workload`; without the variable
`ENVIRONMENT` the reader is off), the record permits its kind of source, and the reader
can speak to it. Today that is an `https_rpc` endpoint with a `bind:` locator, or
a managed provider with a [managed adapter](managed-adapter.md), for interactive
reads only. Connector endpoints have no session, so they are passed over.

An endpoint counts as `self_hosted_node` when its provider's `owner_class` is
`designated_owner` or its own `hosting` is `on_prem` or `private_vm`. The
binding does not matter: `RPC_URL_<chainId>` is `external_rpc` only when its URL
is not a node of the owner. The reader cannot see that from a URL, so record
`hosting` before enrolling such an endpoint; without it, the endpoint is taken
for `external_rpc`.

A provider that declares a `credential_ref` needs one: its endpoint is passed
over while [`chain_credentials`](chain-credentials.md) holds no active, unexpired
reference for it with its secret in place, and the read gives
`no_routable_endpoint` when no other endpoint is left. A provider without a
`credential_ref` is keyless. A keyless endpoint may answer in `on`. Its network
id and genesis hash are checked like any other's, so it is **not** marked
`unverified_source`; `source.effective` names it. That mark is only for the
public RPC of the present path, whose network nobody checks.

The seeded chains have no genesis hash recorded and no revision is published.
**In production every read would therefore fall back with
`no_routable_endpoint`** until an operator records identities, verifies
endpoints and publishes revisions (#214).

## Use

```js
const reader = await chainReader(env, { family: "lending" });
```

| Member | What it does |
|---|---|
| `mode`, `reason`, `modeOf(chainId)` | the mode of the reader, and of one chain |
| `call(chainId, to, data, legacy)`, `callMany(chainId, calls, legacy)` | a read with its legacy path; `legacy(served)` names its tier through `served` |
| `logs(chainId, { address, topics }, pick, legacy)` | every matching event since the first block; `pick` turns the events into the kind of answer `legacy` gives |
| `read(chainId, op, request)`, `callLatest(chainId, to, data)` | a routed read without a legacy path; `!ok` carries `reason` |
| `adapterFor(chainId, capability)` | the adapter the revision asks first; null unless the chain is `on` |
| `sourceOf(chainId)` | which source answered |
| `trace()` | per chain: mode, source, reasons, `read_status` and `block` |
| `settle()` | runs the shadow reads; call it once, before the response is returned |

For a chain that is `on`, `block` is `{ number, hash, finality }` of the routed
answers, or null when there was none. `finality` is `latest`, `finalized_tag` or
`confirmation_depth`. `read_status` is:

| Value | Meaning |
|---|---|
| `complete` | the reader answered every read, at `block` |
| `mixed` | every read was answered, some or all of them by the legacy path, which names no block |
| `partial` | at least one read was answered by nobody |
| `failed` | no read was answered |
| `not_read` | nothing was asked |

`shadowCompare(label, legacyFn, readerFn)` is the comparison on its own.

One reader serves one request. Only the request budgets of the registry rows
are shared between requests of an isolate.

## Lending and health factor reads (`GET /api/defi`)

`worker/handlers/defi.js` makes one reader per request (family `lending`) and
hands it down as `ctx.reader` to every contract read of `lib/defi.js` and
`lib/morpho.js`. The record permits the five tier-1 chains. The token
prices stay on the present path. No other caller of these modules
passes a reader, so wallet scores, alerts and sign-in are unchanged.

**No node in `RPC_URL_<chainId>`.** When the reader fails there, the present path reads
one by one from Etherscan, Morpho included, as with the flag absent. Live Uniswap
positions are the exception: the explorer cannot count them, so they stay unread
and `positionsAttempted` says that they were tried.

`lib/defi.js` keeps two settings of a Compound market in the shared KV cache
`DEFI_CACHE`: the collateral asset list (7 days) and the base price feed address
(30 days). On a chain that is `on` it neither reads nor writes them: they are
read again in each request. So a routed value never reaches a caller without a
reader, switching the flag off restores the present numbers at once, and
`source` covers every contract input. Token prices do not come from a node and
stay in the shared cache.

With the reader off or in shadow, the response has the same bytes as before it
existed (`test/fixtures/chain-reader/defi-golden.json`), apart from the Uniswap
row on Base, which now says that its contracts are not read. A chain that is `on`
gains:

- `source.requested`: `chain_reader`;
- `source.effective`: the endpoint id, or `legacy_etherscan` or
  `legacy_public`, or `none` when nothing answered. When several sources
  answered it is the weakest one, with `source.mixed: true`;
- `source.reason`: the first reason for a legacy value, when there was one;
- `unverified_source: true`: at least one value came from the public RPC, which
  has no credential and no network identity check (#212).

**Morpho borrow events.** The markets of a wallet come from its borrow events
since the first block (`reader.logs`, capability `logs`). A node that no longer
holds the old events answers with fewer or none, which looks like a wallet
without debt. So an endpoint is asked only when its registry row for `logs`
declares `earliest_block` 0 and no `max_log_range`, or one above the current
block number. The declaration is the operator's: the probe of enrollment reads
ten blocks and does not prove it, so compare in `shadow` first. The scan ends at
the block of the contract reads. An endpoint that does not qualify, or fails,
leaves only this read to the present path.

A read that nobody answers stays `readFailed`, as before; it is never zero debt.

**Cost.** The database costs more than the endpoints do. One request for the
fixture wallet over the five tier-1 chains (`test/chain-reader.mjs` measures it):

| Mode | D1 statements | Node requests | Requests of the present path |
|---|---|---|---|
| `off` | 0 | 0 | 75 |
| `shadow` | 241 at most | 72 at most | 75 |
| `on` | 852 | 275 | 0 |

Loading the registry takes 5 statements. The first routed read of a chain then
takes 22 statements and 6 node requests, each later one 9 and 3 (block, call,
block again): every node request reads the endpoint row, the allowed hosts and
the credentials, and one with a credential takes two statements more. A batch
becomes single reads. The fixture wallet has one collateral asset per market; a
market with more assets, or a wallet with more positions, costs more in `on`, up
to the limit of 300 routed reads. A fallback adds the request of the present path.

Before switching `shadow` or `on`, check two limits of the Worker's plan per
invocation: D1 queries and subrequests. On a plan with 50 of either, neither
mode fits. Listing fewer chains lowers both numbers.

## Wallet score reads (`GET /api/wallet-score`)

Family `wallet_score`. `scoreAndPersistWallet` makes one reader per score, also
for `POST /api/health-score`. Four inputs go through it, each under its own name:

| Input | Routed read | Present path |
|---|---|---|
| `native_balance` | `getBalanceAt` at the chain's block | node, Moralis, Etherscan |
| `token_balances` | `indexTokenHoldings` | Moralis, Etherscan |
| `lending` | contract reads at the same block | node, Etherscan |
| `account_age` | `indexFirstTransaction` | Etherscan |

Snapshot votes and prices are not chain reads and stay as they are.

- **`input_sources`.** In `on`, the answer gains one row per input and chain:
  `source` as above, `read_status`, `block` and `trace`. `trace` is a digest over
  the trace records ([input-trace](input-trace.md)) of the routed reads, null when
  there were none. The digest holds no address. The rows are not stored.
- **`legacy_moralis`** is a third legacy name. `cache` stands for a first
  transaction remembered in `DEFI_CACHE`, which does not say who gave it. That
  entry is shared with the present path and is written in `on` as well.
- **A token without decimals** sends the whole token list to the present path:
  its contract would be asked through another source than the one named.
- **One missing index source** stops that input only. The chain's other reads go on.
- **A failed input stays failed.** The score is then not stored, as before.
- **Shadow** compares after the score is stored, so it cannot change it.

**Scheduled rescores stay on the present path.** One score may cost 300 routed
reads of 3 requests, and a rescore has 80 requests in all. A scan with fewer than
1,000 requests left gets no reader (`READER_MIN_BUDGET`). To use the reader there,
raise `RESCORE_SUBREQUEST_BUDGET` first. For the fixture wallet a score takes 91
requests without the reader and 326 in `on`.

The two index reads cannot be routed yet: each has one provider, and a routing
revision needs two ([managed-adapter](managed-adapter.md)).

## Alert scans (`scanAlertRules`, every five minutes)

Family `alerts`. One reader serves the tick. Two reads go through it:

| Input | Routed read | Present path |
|---|---|---|
| `lending_health` | contract reads at the chain's newest block | node, Etherscan |
| `approvals` | `getLogs` up to the final block | Etherscan, up to the newest block |

**Approvals wait for the final block, on Ethereum only.** That is the one chain
with an approved rule (`worker/lib/chain/finality-policies.js`, decision D07 on
#208). In `on`, an approval alert there comes about 13 to 20 minutes later than
today, and never for a block that was replaced. The other chains keep today's
scan and log `no_approved_finality_rule`.

- **Two cursors.** The present cursor (`approval-scan`) stays a block number, so
  switching off needs no repair. A second row (`approval-scan-final`) keeps the
  hash of that block, the last final block, and the approvals of about a day.
- **Going back.** After the present path has run, the scan starts again at the last
  final block. It skips what the rules have already dealt with, by transaction,
  token and spender. It goes back at most ten recorded ranges and 7,200 blocks, so
  that a long failure does not keep a wallet on the present path. It always covers
  the blocks that were not final when they were read. When ten ranges are too few
  for that, the present path keeps the wallet (`log_range_too_long`).
- **Another hash at a final block** is logged as `final_block_replaced`, and the
  present path runs.
- **Fallback.** Any failure runs the present path in the same tick: nodes down, a
  final block over an hour old, or no `max_log_range` on record for an endpoint.
- **A node that stands still** is not asked for a health factor. Its newest block
  must be at most five minutes old.
- **When the switch goes to `on`**, for the first time or again, an approval of the last minutes can be sent a
  second time, once: nothing on record says that the present path sent it.
- **Allowance.** Reader requests come out of `ALERT_LIVE_BUDGET`. In `on` the reader
  needs at least 300 (`READER_MIN_ALERT_BUDGET`); the default is 30, and with that
  the scan keeps the present path. The present path is paid for first, so a late
  failure leaves no loan unread.
- **Shadow** compares after every alert was sent, with what is left of the allowance.
  Loading the registry uses a few D1 calls of the tick. With a small
  `ALERT_SCAN_D1_BUDGET`, which is not set by default, fewer rules get their turn.
- **Log.** `chain_reader_alert_scan` names the source, block and fallbacks per
  chain. No line names a wallet, token or spender.

## Portfolio, on-chain and gas routes (#1722)

| Route | Family | Input and routed read | Stays on the present path |
|---|---|---|---|
| `/api/portfolio`, `/api/portfolio/_diag` | `portfolio` | `native_balance`: `getBalanceAt`; `token_balances`: `indexTokenHoldings` | prices |
| `/api/onchain/snapshot` | `portfolio` | `native_balance`; `transaction_count`: `getNonceAt`; `latest_block`: `getHead` | prices |
| `/onchain/{wallet}` | `portfolio` | `token_balances`: `balanceOf` of each token | both transaction lists: a node has no address index |
| `/api/gas` | `gas` | `gas_price`: `getFeeData` | nothing |

- **In `on`** the first three gain `input_sources`, one row per input and chain, as
  on the wallet score. A gas row gains `source`, and `unverified_source` when the
  present URL answered. Off and in shadow the bytes are today's.
- **Gas** keeps an answer of mode `on` under its own cache key, `gas:reader`.
- **A fee that is missing or malformed** goes to the present path. When that fails
  too, `gwei` is null with an error, never 0.
- **The proposed record gives `gas` no source**, so the flags alone change nothing.
- **A wallet score** hands its own reader to the portfolio scan, and the family
  `portfolio` has no effect on it.
- **Shadow:** a fee or a head moves between two reads, so a mismatch there is usual.
- `/onchain/{wallet}` reads up to 1,000 tokens per chain. After 300 routed reads or
  8 seconds the rest comes from the present path.

## Not in this slice

A pinned block in the response, endpoint health in routing (`isHealthy` answers
true), the connector adapter, and any change to a stored rating. The
[managed adapter](managed-adapter.md) serves the wallet score and the portfolio.
