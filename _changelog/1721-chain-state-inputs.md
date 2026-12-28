## Unreleased — List the chain facts that each rating engine needs (#1721)

Documents and one offline suite. No route, job, model or read changes.

- `docs/data-contracts/chain-state-inputs.json` lists every fact that the
  asset-class, look-through, treasury and protocol engines need, with its unit,
  its read, its dataset, its finality class, its owner issue and what the
  engine does when the fact is missing. The page beside it is generated.
- Facts that a node cannot give name their real source type.
- Three facts have no operation in the chain interface yet: they need a storage
  read or a code read.
- No freshness budget is stated, because none is approved (#146).
- The chain interface has two more read-only operations, `getCodeAt` and
  `getStorageAt`, for own nodes. `worker/lib/chain/contract-state.js` reads the
  code hash and the EIP-1967 slots of a contract with them, bound to one block.
  A failed read is `unknown` with a reason, never an empty slot. Nothing calls it
  yet. The three facts above now have an operation.
- The [readiness matrix](docs/architecture/node-rating-matrix.md) lists the
  specified reads of ingestion, look-through, treasury and control evidence. They
  count as not implemented on every chain.
- [index-read-fallback](docs/decisions/index-read-fallback.md) puts the choice
  for token lists and wallet age to the owner. Nothing is decided in it.
- `npm test` now runs `test/chain-state-inputs.mjs`.
