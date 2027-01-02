# Chain History store (#1879, design)

**Nothing runs.** The store has no database, bucket, queue or host. Nothing
imports it. [`tools/history/store/tables.sql`](../../tools/history/store/tables.sql)
is a proposal: it is outside `migrations/`, and no tool applies it. It can
become a migration of a Chain History database of its own once the migration
hold is lifted and the owner approves it.

The store keeps the blocks, bodies and receipts of a chain without a gap,
repairs reorganizations beside the history that is served, and fills old ranges
without getting in the way of new blocks. Its shapes and refusal codes are those
of the contract in [#1873](https://github.com/DeFiScoring/website/issues/1873).

| File in `tools/history/store/` | What it does |
|---|---|
| `segment.js` | Checks a window, packs it, names it by its digest |
| `core.js` | Leases, the write path, recovery after a crash |
| `consumer.js` | Applies each reference once; dead letters |
| `generations.js` | Watermarks, finality, freeze, rewind, backfill, moves of the read pointer |
| `backfill.js` | The backfill runner |
| `reader.js` | Blocks, one transaction, coverage per method |

## Use of the three earlier modules

They are unchanged.

| Module | Here |
|---|---|
| `ingest-outbox.js` (#788) | Settings, reference fields and refusals are imported. Its in-memory stores become tables. The suite runs one story through both and compares the watermarks at every step |
| `fork-recovery.js` (#789) | `classifyFork`, `releaseReview` and `runRange` are called as they are |
| `checkpoint-store-d1.js` | Its commit pattern: one fenced update first, and every other statement asks for its commit id |

## One window

1. **Check.** Each height once, each block linked to the one before, as many
   bodies and receipts as the header names, each in its place, log numbers
   without a hole, and gas that adds up to the header's.
2. **Journal.** What is under way, so that a restart can name it.
3. **Segment.** Gzip in R2 under the SHA-256 of the text before compression. An
   existing object is never written again.
4. **One D1 batch.** Manifest, pending work, and the read pointer if the
   partition is new.
5. **Queue.** A reference of less than 1 KB, never data. Then the mark as sent.

`recover` repairs a crash between any two steps. It reports segments that no
manifest names and deletes none.

**What the check does not prove.** It does not compute the receipts root or the
block hash. If a source leaves out the last logs of the last receipt, only the
receipts root shows it. That check belongs to the source adapter of
[#1874](https://github.com/DeFiScoring/website/issues/1874), before this store.

**Condition for whoever connects a source.** The root has to be checked before the
receipts take the shape of the contract. That shape drops the old `root` field, so
a block from before Byzantium cannot be checked later. A network whose rules for
the root are not known has no such proof and must not be stored as if it had one.
Polygon is one: its state-sync receipt is outside the root.

## Watermarks

| Height | Means |
|---|---|
| received | read from the source and in the journal |
| decoded | checked, stored and in the manifest |
| reconciled | its effect is in the index |
| finalized | the source's final hash equals the held one |
| published | served |

Each is contiguous: one missing window holds it back.

## Generations and the read pointer

A generation is one attempt at a run of partitions. `history_view` names one
generation for each partition, and that is all a reader follows.

- **Reorganization above finality.** A new generation copies the partition up to
  the common ancestor, takes the new branch, and builds its index again. Readers
  keep what they had. The pointer moves in one batch for all partitions, and
  only when the stored segments and index rows equal an independent rebuild. The
  old generation stays and is marked stale. Its late messages do nothing.
- **Disagreement about a final block.** Every writer of the chain stops. What is
  served goes back to the last window both sides agree on. A reviewer other than
  the one who raised it decides: the held history stands, or only a rewind may
  write. Each decision leaves a receipt.
- **Backfill.** A lane, a lease, a queue and a generation of its own. It is
  served only when it is whole, final, equal to an independent rebuild, and
  linked to its neighbours.

The independent rebuild has to come from a second source. The store compares the
digest it is given and cannot tell where that came from.

## What a reader sees

- **One statement decides each answer,** so a publication, a backfill or a
  switch cannot fall between two reads and make a stored transaction look absent.
  After the segment was read, the reader asks once more whether the answer still
  holds.
- **`generation` changes only when served blocks were replaced,** and after every
  freeze that led to a rewind. A fork above the checkpoint ends no page.
- **The switch moves the checkpoint too,** so its hash always belongs to the
  branch that is served.
- **`head()` reads one row** and gives only generation and checkpoint. An index
  or a cache asks for it at every request, so that a freeze works at once.
- **An unknown hash reads no window.** That the history is whole follows from the
  generations: forward history is published without a gap, and a backfill is
  attached only when it is whole.
- **`coverage()` has a row for every method of the contract.** Transfers and state
  are one gap, because other parts answer them. `measured` is always null: it is
  the proof that a second source checked every block
  ([#1874](https://github.com/DeFiScoring/website/issues/1874)), and the store has
  none. Until a reader can ask for that proof, stored history counts as unchecked.
- Gaps, absences, generations and refusals have the shapes and codes of the
  contract. The reader knows one reason for a gap: `not_ingested`.

## Effect on scoring

Backfill asks how far forward ingestion is behind before every read, and stops
at 64 blocks or when it does not know. The store refuses a resource whose name
is on the production list, and one queue for both lanes. No file of the scoring
Worker uses it. **The effect on a running system is not measured**, because
nothing runs. Shared provider limits are divided by the pools of
[#1875](https://github.com/DeFiScoring/website/issues/1875).

## Proposed limits

None comes from a measurement. They need the chains' real block sizes and the
limits of the plan before anything is created.

| Limit | Value | Bounds |
|---|---|---|
| Partition | 8,192 blocks | The cost of one rewind |
| Window | at most 128 blocks | One read from the source |
| Windows per partition | 512 | Windows too small to finish the partition are refused |
| Segment | 32 MiB before compression | Memory of one consumer |
| Journal | 64 entries | Full means: ingestion waits |
| One read | 1,024 blocks | Segments opened for one answer |
| Windows per database | warning at 1.8 million, stop at 2 million | Size of one D1 database |

When a database is full, `seal` closes it at a partition boundary that is final
and served, and returns the height and hash the next database starts from. So no
reorganization can cross from one database into the next.

## Open

- **Reads across two databases** of one chain are not built.
- **Coverage** reads every served window. A service should keep the answer per
  generation and checkpoint.
- **The index** holds only transaction hashes, to show that an effect happens
  once. [#1880](https://github.com/DeFiScoring/website/issues/1880) replaces it.
  At full size these rows do not fit beside the manifest.
- **The journal** is an interface: `put(key, value, max)` has to refuse when it
  is full. The intended home is the Durable Object of the chain (#1875).
- **Retention** of stale generations and unnamed segments is an owner decision.
  Nothing is deleted until then.
- Batches are assumed to be all-or-nothing, as in
  [checkpoint-store-d1](checkpoint-store-d1.md). The tests model that.

## Tests

`node test/history-store.mjs`: 158 checks, offline, with a fixed clock. Five
crash points, a lost database answer, repeated and reordered messages, dropped
blocks, truncated receipts, an interrupted backfill, a reorganization across two
partitions, a replayed dead letter and a rebuild from an empty database all end
in the output of a clean run. 71 rules were broken one at a time, and each was
noticed.
