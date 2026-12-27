## Unreleased — Our own nodes instead of Alchemy (#1753, #1714)

- Alchemy is removed. Contract reads, native balances, transaction counts, Uniswap positions and the second lookup of Morpho markets go to our own node first.
- Token lists come from Moralis, then Etherscan. NFTs come from Moralis, then Reservoir. A node has no index of either.
- The first transaction of a wallet comes from Etherscan only. With a free Etherscan key, Optimism and Base are not read: the age is then a lower bound that names them.
- For operators: a wallet score is stored only with `ETHERSCAN_API_KEY`, `MORALIS_KEY` and the four nodes in `SECRETS.md`. Set `RPC_URL_1` for Ethereum too. `ALCHEMY_KEY` is not read any more: after the deploy, delete the secret and revoke the key.
