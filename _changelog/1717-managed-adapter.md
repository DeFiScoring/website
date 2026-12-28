## Unreleased — Etherscan and Moralis behind the chain interface (#1717)

- `worker/lib/chain/adapters/managed.js` gives the token list of an address
  (Moralis) and its first transaction (Etherscan) as typed reads. Anything a
  provider cannot do, or cannot pin to a block, answers `unsupported`.
- The chain reader can build it for a managed endpoint. The reader stays off by
  default and no rating calls these reads, so no score changes.
- `npm test` now runs `test/managed-adapter.mjs`.
