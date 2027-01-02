# Chain History API: the gateway (#1881)

Parent: #1871. Answers and errors: [contract](../api/chain-history/README.md) (#1873).
Rights: [commercial-history-rights.md](commercial-history-rights.md) (#1872).
Charges: [history-credit-ledger.md](history-credit-ledger.md) (#1882).

**State: proposed, on fixtures.** No Worker uses it. There is no route, binding,
key, limit or switch for it, and with the committed rights it refuses everyone.

| File in `tools/history/gateway/` | Job |
|---|---|
| `gateway.js` | One request from start to end |
| `request.js` | A request becomes a bounded operation. Anything outside the contract is refused |
| `authority.js` | Whether a key, its maker, project and grant are valid now |
| `limits.js` | Names of the limits, and a limiter that counts |
| `cursor.js` | Signed page cursors |
| `answers.js` | Whether a source answered this question, and the two notations |
| `store-source.js` | The store (#1879) and the indexes (#1880) as one source |

## One request

1. **Form of the key.** A key for `/api` or `/v2` is refused without a lookup.
2. **Key, maker, project, grant.** Asked from the site, never kept.
3. **Limits,** before anything is parsed.
4. **For each member:** switches, grant, rights, then the checkpoint. Up to here no
   source is asked. **Every type of data in the answer needs its own right:** a
   block with its transactions needs the one for transactions, a receipt the one
   for its logs. Coverage follows the same rule and shows a method without a right
   as one gap, `no_right`.
5. **Key and grant again,** then the hold, the source or cache, the check and the charge.
6. **Key, grant and rights once more** for everything that is about to be sent, with
   the grant just read. What has ended is not sent, and its charge is given back.
   If that fails, `usage` is null.

A cached answer goes through steps 5 and 6 too. If the site cannot answer, the
request ends with `authority_unavailable`.

## What gives access

Only a grant with `product: "chain-history"` and `paid: true`, for this environment,
chain and method, with an agreed price version. `bulk_api.requests.day`, a `/v2`
sandbox key and every other plan give nothing.

A revoked, expired or unknown key, a deleted member and a closed organization all
get the same `unauthenticated`, so that nobody learns which keys exist.

## What a refusal says about money

If the customer sent an `Idempotency-Key`, the gateway asks the ledger about that
key before it refuses. A charge from an earlier try is named (`charged: true`). If the
ledger does not answer, or the request was over a limit, `usage` is null. It never
says "not charged" without knowing.

A free repeat that is refused gives nothing back, because the answer may have been
delivered before. One key covers one form of a request, so a call and a batch of one
under the same key are a conflict.

**Known effect:** if the key check is down at step 6, the charge is given back and that
`Idempotency-Key` is used up. The next try needs a new one.

## Limits

None has a default, and a missing one keeps the gateway off. Numbers need the
measurement of #1884 and the owner.

| Limit | What it stops |
|---|---|
| `deadline_ms`, `settle_ms` | A slow body, key check, source or ledger |
| `response_bytes` | The data of one answer, or of a whole batch together |
| `organization_open`, `global_open` | Requests at the same time |
| `project_`, `organization_`, `global_per_minute` | Members asked, charged or not. A broken request counts as one |
| `organization_failed_per_minute` | Free failures, because each can cost a source read |
| `peer_refused_per_minute` | Keys from one address that are wrong or have no plan |

The last two are counted before the work and taken back when it succeeds. Otherwise
many requests at one moment, or one batch, could pass them. So they also count what
is still running and may not be lower than `organization_open`. Customers who share
one address share the last one.

Body size, batch length, range and filter width come from the contract.
`rate_limited` is the customer's own limit. `at_capacity` is ours.

**Scoring keeps its capacity.** The gateway asks only for the pool `user_reads` of
#1875 and never for `scoring`. Pool and limiter may answer later, as they do from a
Durable Object. None is waited for without an end. Without an answer the request is
refused, and a place that comes too late is given back. One request holds one slot, and a batch runs its
members one after the other.

## Cache

The key covers the chain, the normalized request, the contract version, the rights
revision, the generation and the environment. An entry holds chain data only. It
has no customer, request id, cursor or receipt, so organizations can share it, and
each pays by itself. An absence is never kept, because it holds only up to one
checkpoint.

**In a batch, a fault stays with its member.** An error of the ledger or of a source
refuses that member only. The others are answered and charged. The charges of all
refused members are looked up at the same time, within one `settle_ms`.

## History that no second source has checked

Stored is not enough. Before each read the gateway asks the chain's `coverage()`. A
height counts only in a range with `measured`, and only for its own method. An answer
needs every method it carries: a block `headers` and `bodies`, with whole transactions
also `transactions`, and a receipt also `logs`.

- Otherwise the answer is `history_unavailable` with the gap, here `not_checked`. It is
  free. Where the heights are known, no source is asked.
- "It does not exist" needs the whole history to the checkpoint.
- A cached answer goes the same way, so it ends with its evidence.
- Coverage that is down, of another generation, or shorter than the checkpoint serves nothing.

**This is the strict default. Whether unchecked history may be served with a mark is
open for the owner.** A request asks for the coverage once, also for a batch, and again
only if the chain has moved meanwhile. A store should keep it at hand.

## What the parts must provide

- **Every source** says `live: true`, or gives the `artifact` it reads with its own
  parts. Each answer names its generation and checkpoint, and an absence the range it
  searched. A store that froze during the read is refused, because its checkpoint is
  then below that of the answer.
- **#1879, store:** `createReader` fits as it is. Tried with the code of #1906 at
  `f410f9f3`: blocks, transactions, receipts and absences are served unchanged.
  Until coverage is complete, that route refuses. It has to be put together from
  several parts: the reader gives the blocks to receipts, the indexes logs and
  transfers, the state store its own row. `measured` comes from whoever holds the
  evidence that an independent source checked every block, never from the store.
- **#1880, indexes:** `blockByHash(hash, pin)`, `logs(…)` and `transfers(…)` as
  described in `store-source.js`. The gateway signs the cursor. `next` is the
  index's own place, as text of up to 512 characters. Without an index those reads
  are `not_enabled`, never empty.
- **The site:** `resolve(key digest)` with the record described in `authority.js`.

## Proposal for the integrator

Nothing here is done, and each row needs approval. It follows the design of #1875.

| Where | Change |
|---|---|
| `tools/history/worker/index.js` | When `refusals(env)` is empty, call `createGateway` with the bindings. `HISTORY_DISPATCH` is the main switch |
| `HistoryPayer` | Becomes the ledger object of #1882 |
| `HistoryChain` | Holds the pools and the limiter. Counting in each isolate would multiply every limit |
| Site | Exports `HistoryAuthority.resolve(digest)`. This is the only private binding into the site |
| Site, tables | Keys with the prefix `dfs_hst_`, stored as a digest, and grants. They need a migration, so they wait for the hold |
| Secret | One for cursors, at least 32 bytes. Changing it only ends open pages |

Scoring and alerts do not call this gateway. Their reads go to the chain object under
their own pool.

## Open

- All limits, the key prefix and every switch: owner, after a measurement.
- The coverage answer shows one unit per call as its quote. A tariff with other
  units needs a quote for each method in the contract.
- A batch can read two checkpoints if one becomes final meanwhile. Then the
  checkpoint header is left out.
- A repeat asks for the same answer only if the request names fixed heights.

**Undo:** revert the change. Nothing uses these files.
