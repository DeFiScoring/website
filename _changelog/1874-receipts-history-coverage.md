## Unreleased — Read transactions and receipts, and record which history a node has (#1874)

- The chain interface can read a transaction, its receipt and the transaction list of a block, over HTTPS, the outbound connector and the simulator. Each record is checked against its block. The node's own record is kept apart from the typed fields.
- An unknown, unmined or deleted transaction is unavailable, never "does not exist". A receipt whose events do not fit its own filter and numbering is refused.
- A block read over HTTPS also gives the node's own header. With it, all receipts of a block can be checked against the header's receipts root, which shows an event that was left out or changed. Nothing in production does this yet. The check is for Ethereum only and refuses every other network. Which transaction made an event is checked only when the block's full transactions are given too, and the result says whether that was done.
- History is recorded per kind of read, with its holes. Before, one old balance was taken as proof that a node had everything since then. Enrollment no longer accepts a first block without such a check.
- A log that the node marks as removed refuses the whole read.
- Nothing is switched on. No node is checked or admitted by this, and no service can request the new reads yet.
