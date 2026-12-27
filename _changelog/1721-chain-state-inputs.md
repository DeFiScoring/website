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
- `npm test` now runs `test/chain-state-inputs.mjs`.
