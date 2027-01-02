# Chain History index (#1880)

**Nothing runs this.** It is a builder and a reader for the proposed Chain History API
([#1871](https://github.com/DeFiScoring/website/issues/1871)), tested on invented blocks. There is no binding, route,
table or stored data. Code: `tools/history/index-build.mjs`, `tools/history/index-read.mjs`. Suite: `test/history-index.mjs`.

## What is indexed

| View | Key | Row |
|---|---|---|
| Transactions | hash | Where it is: block, hash, index |
| Transfers | address and kind: `native`, `erc20`, `erc721`, `erc1155` | The movement. One ERC-1155 batch gives one row per item |
| Logs | contract; first topic | The log |

Each view has its own coverage. Internal calls, movements that only a trace shows, bridge matching and prices are not
indexed. **Transfers are not a full ledger of a wallet.**

Order: block, transaction, log, place in the log. The native transfer of a transaction comes before its logs.

## Runs

- One **run** covers one unbroken block range. It is one object under its own digest and never changes.
- Inside a run is a search tree of pages of about 16 KB. Each page holds the digests of the pages below it, and the
  manifest holds the digest of the top. Every page that is read is checked on the way down.
- When 8 runs have the same level, they become one run of the next level. A lookup therefore opens a few runs, at most
  7 for each level.
- The **manifest** is the only part that changes: runs, gaps per view and checkpoint. About 3 KB in the measurement
  below. Objects are written first, so a crash leaves at most unused objects.

## Rules for entries

| Case | Rule |
|---|---|
| Transfer to oneself | One entry, direction `self` |
| Mint and burn | The zero address is the sender or the receiver |
| Amount 0 in an event | Kept |
| Native value 0 | Kept for a plain payment (no input). Left out for a call or a creation, which would otherwise fill every history |
| Creation with value | The new contract is the receiver |
| Failed transaction | Moves nothing |
| Receipt without a status (before the field existed) | Nobody can tell whether the value moved. Native transfers are a gap at that block |
| A transfer event that breaks its standard, such as an old NFT | Not decoded. It stays in the logs, and `undecoded` counts it |
| The same log delivered twice | Once. Two different logs at one index are a gap |

**Ids** hold chain, block, the start of the block hash, transaction, log and place. They are equal across pages and
generations while the block is the same, and differ when a fork replaced it.

## What is not known

A block without bodies, without receipts, with a hole in its logs or with contradictory parts is a gap in the views that
need it, with a reason of the contract. A query that touches a gap is `history_unavailable`. It is never a shorter list.
"This transaction does not exist" is said only when every block to the checkpoint is indexed.

Logs that are cut off at the end of a block leave no hole. Only the receipts root proves that they are complete. Whoever
stores the block has to check it (#1874, #1879).

## Pages and cursors

- All pages are read at the checkpoint of the first, also while new blocks are added.
- A cursor is signed and bound to query, chain, generation, checkpoint, caller and revision of its rights. It lives
  15 minutes from the first page. It shows neither the caller nor the address.
- One request examines at most 2,000 entries and about 200 pages. If that is not enough, the page is short and has a
  cursor. **A short or empty page is the end only when `next_cursor` is null.** Its `searched` names only the blocks it
  reached, and the last of them may go on with the next page.
- A cursor also holds the hash of the last block of its range and of its checkpoint. If the index no longer has them, the
  answer is `generation_replaced`, also when the generation kept its name.

## What it expects from stored history (#1879)

- Final blocks in order, in the shapes of the contract (#1873), or a height with a reason why it is missing. Blocks that
  do not connect are refused. What stands on both sides of a missing height may be two branches. No answer spans it,
  and filling it proves the link or is refused. Coverage names the height after it in `unlinked`. So does each answer that
  lies below it while its checkpoint is above: until the gap is filled, nobody has proven that both are one branch.
- The index checks the branch itself and does not rely on a new name for each replacement.
- A store with `put(key, bytes)` and `getRange(key, offset, length)`.
- `current(chain)`: the manifest that is served now. Switching it is the switch of the generation. Its checkpoint may be
  lower than the last indexed block, for example after a freeze. Nothing above it is then shown. It is asked again before
  an answer leaves, so a switch during the read gives `generation_replaced` and not an old answer.
- Replacing a block is a new generation with its own manifest. The old one stays whole.
- Filling a gap (`fillGap`) keeps the generation. No answer given before changes, because a range with a gap was refused.
  The new blocks have to connect to the runs they touch.

### The connection

`tools/history/index-feed.mjs` follows the reader of the history store (`tools/history/store`). It never decides what is
final, which branch is right or what is missing.

- **`syncIndex`** reads behind one pin: new blocks first, then older ranges, the newest of them first. It stops at a budget
  and can go on later. If the history was replaced or taken back during the run, it gives back the manifest it got.
- **Another generation** of the history means a new index from the start. Until it is built, the index answers
  `source_unavailable`. A fork above the checkpoint does not change the generation, so it costs nothing.
- **`followHistory`** asks the head of the history, one row, at each request which generation and checkpoint are served. So a freeze takes the
  index back at once, without a run.
- **`history` is asked for by chain.** Every chain begins with `gen_1`, so a generation does not say whose it is. A manifest
  of another chain is refused.
- **An index that began during a freeze** can end below a gap. It goes on at the newest range, and what lies between is
  filled later like any older range.
- **Damaged index objects** are errors when they are read. A rebuild writes them again. A manifest of another `schema` is
  built anew.
- **Condition:** the ranges of `receipts` stand for all methods, because the store keeps a window only whole. If ranges
  can differ by method one day (#1874), this has to change first.
- **One manifest has one writer.** Where it is saved, and how a second writer is refused, is not decided here.

Suite: `test/history-index-feed.mjs`, with the real store on proposed tables and a bucket in memory.

## Measured

`node tools/history/index-bench.mjs`: 2,000 blocks, 20,000 transactions, 1,000 calls each, pages not compressed, no
page kept between requests ("cold"). Reads and bytes are exact for this data.

| Query | Row under each key: reads, MB | Row stored once: reads, MB |
|---|---|---|
| Transfers, ordinary address | 18,232, 204 | 27,300, 352 |
| Transfers, busy address | 8,061, 115 | 10,494, 155 |
| Logs of one contract, 100 blocks | 8,209, 105 | 10,093, 135 |
| Transaction by hash | 14,830, 157 | 14,612, 160 |
| Index size | 57.3 MB | 36.9 MB |

With all pages kept in memory ("warm") each query needs fewer than 100 reads per 1,000 calls. The times of the script
are of one computer with a store in memory, so they are not repeated here: **they say nothing about R2**.

**Proposal:** the row under each key. It reads less for lists and costs about 55 % more space on this data.

A query that ends below the checkpoint also reads the hash of its last block, about 3 reads. That shows in the log
query of 100 blocks.

An ordinary address costs about 18 reads per call, because its few rows can be in any run. If measured latency on R2
misses the target, the alternatives are: keep the upper pages in a cache, merge more runs at once, or keep a small
filter per run that says which addresses are not in it. None is built.

## Open

- Latency and cost on R2, on a real chain. Nothing was measured there.
- Merging holds the merged runs in memory. A real chain needs a merge that streams.
- Compression.
- After a replaced final block the whole index is built again. Keeping the runs below the fork would save that.
- Replaced block hashes (`not_canonical`) are known to the fork rules, not to this index.
