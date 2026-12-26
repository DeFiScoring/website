## Unreleased — Chain reader: all answers of a request come from one block (#208, #212)

- Fixed: when a reorg replaced the newest block between two reads, the chain reader joined
  answers from two different blocks. It now compares the hash of the block, refuses the
  answer with the reason `block_replaced`, and the present path answers instead.
- `trace()` now names the block, its hash, its finality and whether every read was answered.
- The chain reader is off in production, so no score, alert or page was affected.
