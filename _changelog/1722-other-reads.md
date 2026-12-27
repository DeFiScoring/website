## Unreleased — Portfolio, gas and on-chain routes through the chain reader (#1722)

- `/api/portfolio`, `/api/onchain/snapshot` and the token balances of
  `/onchain/{wallet}` can be read through the chain reader (family `portfolio`), and
  `/api/gas` through family `gas`. Off by default: nothing changes without the flags.
- The chain interface has a fee read, `getFeeData`. A fee that is missing or malformed
  is an error, never 0.
- In mode `on`, each answer names the source of its chain reads.
- Tests: lending and the wallet score give the same numbers through the chain reader on all
  eleven chains, on simulated chains only. No chain is switched on, and the committed record
  still permits none of the six tier-2 chains.
- Changed inside: the addresses of Moralis and Etherscan requests are built in
  `worker/lib/chain/managed-urls.js`, no longer in `worker/lib/providers.js`. The requests are the same.
