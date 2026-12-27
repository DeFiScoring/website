## Unreleased — Chain reader: all answers of a request come from one block (#208, #212)

- Fixed: when a reorg replaced the newest block between two reads, the chain reader joined
  answers from two different blocks. It now compares the hash of the block, refuses the
  answer with the reason `block_replaced`, and the present path answers instead.
- `trace()` now names the block, its hash, its finality and whether every read was answered.
- A published read needs an approved finality rule for its chain, and reads the block that
  rule names. No rule is stored, so every published read is refused. No depth was added.
- The chain reader is off in production, so no score, alert or page was affected.
