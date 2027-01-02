# Tokens the spam filter must keep

The portfolio leaves out tokens whose name or symbol looks like a phishing lure
(`worker/lib/spam-filter.js`). Some real tokens look like that too. They are
allowed here by chain and contract, never by name or symbol, because a scam
token copies both.

Checked on 2 January 2027. For each row:

- name, symbol and decimals were read from the contract (`name()`, `symbol()`,
  `decimals()` at a public node of that chain);
- the address is in the source file, at the commit that the link names. The
  source belongs to the token's project or issuer. For a bridged or pegged
  token it belongs to the bridge or the chain. Exception: `ETHFI` on Arbitrum is
  from the source code of Arbitrum's own bridge page.

| Chain | Contract | Symbol | Name | Decimals | Source |
|---|---|---|---|---|---|
| 1 | `0x0bc529c00c6401aef6d220be8c6ea1667f6ad93e` | YFI | yearn.finance | 18 | [yearn/yearn-devdocs](https://github.com/yearn/yearn-devdocs/blob/149abd7c944b50adf390635dc2f167d4f91647d6/docs/developers/addresses/core-contracts.md) | <!-- identity-hygiene: public-contract -->
| 1 | `0xf939e0a03fb07f59a73314e73794be0e57ac1b4e` | crvUSD | Curve.Fi USD Stablecoin | 18 | [curvefi/docs](https://github.com/curvefi/docs/blob/80d8b21b9c097c86d214cbbe4b0f24d40dbfd410/docs/developer/crvusd/crvusd.md) | <!-- identity-hygiene: public-contract -->
| 1 | `0x6c3f90f043a72fa612cbac8115ee7e52bde6e490` | 3Crv | Curve.fi DAI/USDC/USDT | 18 | [curvefi/curve-contract](https://github.com/curvefi/curve-contract/blob/574f44027d089de0eac765f5a74ea5ae96aba968/contracts/pools/3pool/pooldata.json) | <!-- identity-hygiene: public-contract -->
| 1 | `0x06325440d014e39736583c165c2963ba99faf14e` | steCRV | Curve.fi ETH/stETH | 18 | [curvefi/curve-contract](https://github.com/curvefi/curve-contract/blob/574f44027d089de0eac765f5a74ea5ae96aba968/contracts/pools/steth/pooldata.json) | <!-- identity-hygiene: public-contract -->
| 1 | `0x3175df0976dfa876431c2e9ee6bc45b65d3473cc` | crvFRAX | Curve.fi FRAX/USDC | 18 | [curvefi/stableswap-ng](https://github.com/curvefi/stableswap-ng/blob/3332cd44656ec64b3c048885e1dd71955254b262/scripts/set_up_base_pools.py) | <!-- identity-hygiene: public-contract -->
| 1 | `0xfe0c30065b384f05761f15d0cc899d4f9f9cc0eb` | ETHFI | ether.fi governance token | 18 | [etherfi-protocol/smart-contracts](https://github.com/etherfi-protocol/smart-contracts/blob/15ff96d4d5e8e6a19a472cd40a7bcb858c9e7a88/script/deploys/Deployed.s.sol) | <!-- identity-hygiene: public-contract -->
| 1 | `0x35fa164735182de50811e8e2e824cfb9b6118ac2` | eETH | ether.fi ETH | 18 | [etherfi-protocol/smart-contracts](https://github.com/etherfi-protocol/smart-contracts/blob/15ff96d4d5e8e6a19a472cd40a7bcb858c9e7a88/script/deploys/Deployed.s.sol) | <!-- identity-hygiene: public-contract -->
| 1 | `0x657e8c867d8b37dcc18fa4caead9c45eb088c642` | eBTC | ether.fi BTC | 8 | [etherfi-protocol/cash-v3](https://github.com/etherfi-protocol/cash-v3/blob/d055de403aa4ab6f85d730fd9f3773eac9ce2dfe/deployments/mainnet/fixtures/top-up-fixtures.json) | <!-- identity-hygiene: public-contract -->
| 1 | `0xf0bb20865277abd641a307ece5ee04e79073416c` | liquidETH | Ether.Fi Liquid ETH | 18 | [etherfi-protocol/cash-v3](https://github.com/etherfi-protocol/cash-v3/blob/d055de403aa4ab6f85d730fd9f3773eac9ce2dfe/deployments/mainnet/fixtures/top-up-fixtures.json) | <!-- identity-hygiene: public-contract -->
| 1 | `0xa0246c9032bc3a600820415ae600c6388619a14d` | FARM | FARM Reward Token | 18 | [harvestfi/harvest-api-v3](https://github.com/harvestfi/harvest-api-v3/blob/0309ffe47e765882b4c358f8ed8ee0126ef68902/data/mainnet/addresses.json) | <!-- identity-hygiene: public-contract -->
| 1 | `0xa95c5ebb86e0de73b4fb8c47a45b792cfea28c23` | SDL | stake.link | 18 | [stakedotlink/contracts](https://github.com/stakedotlink/contracts/blob/fea9c3db03524dd1777db1ef9ec6e0e718058a8d/deployments/mainnet.json) | <!-- identity-hygiene: public-contract -->
| 1 | `0xd31a59c85ae9d8edefec411d448f90841571b89c` | SOL | Wrapped SOL | 9 | [wormhole-foundation/wormhole-connect](https://github.com/wormhole-foundation/wormhole-connect/blob/267c9a649c74097cdbf5096d1d37cb45e7695a5b/src/config/mainnet/wrappedTokens.ts) | <!-- identity-hygiene: public-contract -->
| 10 | `0x9046d36440290ffde54fe0dd84db8b1cfee9107b` | YFI | yearn.finance | 18 | [yearn/yearn-devdocs](https://github.com/yearn/yearn-devdocs/blob/149abd7c944b50adf390635dc2f167d4f91647d6/docs/developers/addresses/core-contracts.md) | <!-- identity-hygiene: public-contract -->
| 10 | `0xc52d7f23a2e460248db6ee192cb23dd12bddcbf6` | crvUSD | Curve.Fi USD Stablecoin | 18 | [curvefi/docs](https://github.com/curvefi/docs/blob/80d8b21b9c097c86d214cbbe4b0f24d40dbfd410/docs/developer/crvusd/crvusd.md) | <!-- identity-hygiene: public-contract -->
| 10 | `0xe0080d2f853ecddbd81a643dc10da075df26fd3f` | ETHFI | ether.fi governance token | 18 | [etherfi-protocol/cash-v3](https://github.com/etherfi-protocol/cash-v3/blob/d055de403aa4ab6f85d730fd9f3773eac9ce2dfe/scripts/gnosis-txs/SetPythOraclesOP.s.sol) | <!-- identity-hygiene: public-contract -->
| 10 | `0xba1cf949c382a32a09a17b2adf3587fc7fa664f1` | SOL | Wrapped SOL | 9 | [wormhole-foundation/wormhole-connect](https://github.com/wormhole-foundation/wormhole-connect/blob/267c9a649c74097cdbf5096d1d37cb45e7695a5b/src/config/mainnet/wrappedTokens.ts) | <!-- identity-hygiene: public-contract -->
| 42161 | `0x82e3a8f066a6989666b031d916c43672085b1582` | YFI | yearn.finance | 18 | [yearn/cms](https://github.com/yearn/cms/blob/fcd2e66e9785963d5248cae44943382e4bdaf664/packages/cdn/tokens/42161.json) | <!-- identity-hygiene: public-contract -->
| 42161 | `0x498bf2b1e120fed3ad3d42ea2165e9b73f99c1e5` | crvUSD | Curve.Fi USD Stablecoin | 18 | [curvefi/docs](https://github.com/curvefi/docs/blob/80d8b21b9c097c86d214cbbe4b0f24d40dbfd410/docs/developer/crvusd/crvusd.md) | <!-- identity-hygiene: public-contract -->
| 42161 | `0x7189fb5b6504bbff6a852b13b7b82a3c118fdc27` | ETHFI | ether.fi governance token | 18 | [OffchainLabs/arbitrum-token-bridge](https://github.com/OffchainLabs/arbitrum-token-bridge/blob/a59ba9f47a9bf916809d199c82a6797934bf19d2/packages/arb-token-bridge-ui/src/util/WithdrawOnlyUtils.ts) | <!-- identity-hygiene: public-contract -->
| 42161 | `0x2bcc6d6cdbbdc0a4071e48bb3b969b06b3330c07` | SOL | Wrapped SOL | 9 | [wormhole-foundation/wormhole-connect](https://github.com/wormhole-foundation/wormhole-connect/blob/267c9a649c74097cdbf5096d1d37cb45e7695a5b/src/config/mainnet/wrappedTokens.ts) | <!-- identity-hygiene: public-contract -->
| 8453 | `0x9eaf8c1e34f05a589eda6bafdf391cf6ad3cb239` | YFI | yearn.finance | 18 | [yearn/yearn-devdocs](https://github.com/yearn/yearn-devdocs/blob/149abd7c944b50adf390635dc2f167d4f91647d6/docs/developers/addresses/core-contracts.md) | <!-- identity-hygiene: public-contract -->
| 8453 | `0x417ac0e078398c154edfadd9ef675d30be60af93` | crvUSD | Curve.Fi USD Stablecoin | 18 | [curvefi/docs](https://github.com/curvefi/docs/blob/80d8b21b9c097c86d214cbbe4b0f24d40dbfd410/docs/developer/crvusd/crvusd.md) | <!-- identity-hygiene: public-contract -->
| 8453 | `0x6c240dda6b5c336df09a4d011139beaaa1ea2aa2` | ETHFI | ether.fi governance token | 18 | [etherfi-protocol/cash-v3](https://github.com/etherfi-protocol/cash-v3/blob/d055de403aa4ab6f85d730fd9f3773eac9ce2dfe/deployments/mainnet/fixtures/top-up-fixtures.json) | <!-- identity-hygiene: public-contract -->
| 8453 | `0x657e8c867d8b37dcc18fa4caead9c45eb088c642` | eBTC | ether.fi BTC | 8 | [etherfi-protocol/cash-v3](https://github.com/etherfi-protocol/cash-v3/blob/d055de403aa4ab6f85d730fd9f3773eac9ce2dfe/deployments/mainnet/fixtures/top-up-fixtures.json) | <!-- identity-hygiene: public-contract -->
| 8453 | `0xd08a2917653d4e460893203471f0000826fb4034` | FARM | FARM Reward Token | 18 | [harvestfi/harvest-api-v3](https://github.com/harvestfi/harvest-api-v3/blob/0309ffe47e765882b4c358f8ed8ee0126ef68902/data/mainnet/addresses.json) | <!-- identity-hygiene: public-contract -->
| 8453 | `0x311935cd80b76769bf2ecc9d8ab7635b2139cf82` | SOL | Solana | 9 | [base/bridge](https://github.com/base/bridge/blob/2bbfe1f67dbae98c5072ab97bb52ba15dd9e2e33/base/deployments/base_mainnet.json) | <!-- identity-hygiene: public-contract -->
| 8453 | `0x1c61629598e4a901136a81bc138e5828dc150d67` | SOL | Wrapped SOL | 9 | [wormhole-foundation/wormhole-connect](https://github.com/wormhole-foundation/wormhole-connect/blob/267c9a649c74097cdbf5096d1d37cb45e7695a5b/src/config/mainnet/wrappedTokens.ts) | <!-- identity-hygiene: public-contract -->
| 137 | `0xda537104d6a5edd53c6fbba9a898708e465260b6` | YFI | (PoS) yearn.finance | 18 | [yearn/yearn-devdocs](https://github.com/yearn/yearn-devdocs/blob/149abd7c944b50adf390635dc2f167d4f91647d6/docs/developers/addresses/core-contracts.md) | <!-- identity-hygiene: public-contract -->
| 137 | `0xc4ce1d6f5d98d65ee25cf85e9f2e9dcfee6cb5d6` | crvUSD | Curve.Fi USD Stablecoin(PoS) | 18 | [curvefi/docs](https://github.com/curvefi/docs/blob/80d8b21b9c097c86d214cbbe4b0f24d40dbfd410/docs/developer/crvusd/crvusd.md) | <!-- identity-hygiene: public-contract -->
| 137 | `0xd93f7e271cb87c23aaa73edc008a79646d1f9912` | SOL | Wrapped SOL | 9 | [wormhole-foundation/wormhole-connect](https://github.com/wormhole-foundation/wormhole-connect/blob/267c9a649c74097cdbf5096d1d37cb45e7695a5b/src/config/mainnet/wrappedTokens.ts) | <!-- identity-hygiene: public-contract -->
| 56 | `0x88f1a5ae2a3bf98aeaf342d26b30a79438c9142e` | YFI | yearn.finance | 18 | [bnb-chain/bcfusion](https://github.com/bnb-chain/bcfusion/blob/26b36d15803eb30edfa1db08290c0fd8d247c42c/README.md) | <!-- identity-hygiene: public-contract -->
| 56 | `0xe2fb3f127f5450dee44afe054385d74c392bdef4` | crvUSD | Curve.fi USD Stablecoin | 18 | [curvefi/docs](https://github.com/curvefi/docs/blob/80d8b21b9c097c86d214cbbe4b0f24d40dbfd410/docs/developer/crvusd/crvusd.md) | <!-- identity-hygiene: public-contract -->
| 56 | `0x1d2f0da169ceb9fc7b3144628db156f3f6c60dbe` | XRP | XRP Token | 18 | [bnb-chain/bcfusion](https://github.com/bnb-chain/bcfusion/blob/26b36d15803eb30edfa1db08290c0fd8d247c42c/README.md) | <!-- identity-hygiene: public-contract -->
| 56 | `0x3ee2200efb3400fabb9aacf31297cbdd1d435d47` | ADA | Cardano Token | 18 | [bnb-chain/bcfusion](https://github.com/bnb-chain/bcfusion/blob/26b36d15803eb30edfa1db08290c0fd8d247c42c/README.md) | <!-- identity-hygiene: public-contract -->
| 56 | `0x7083609fce4d1d8dc0c979aab8c869ea2c873402` | DOT | Polkadot Token | 18 | [bnb-chain/bcfusion](https://github.com/bnb-chain/bcfusion/blob/26b36d15803eb30edfa1db08290c0fd8d247c42c/README.md) | <!-- identity-hygiene: public-contract -->
| 56 | `0xba2ae424d960c26247dd6c32edc70b295c744c43` | DOGE | Dogecoin | 8 | [bnb-chain/bcfusion](https://github.com/bnb-chain/bcfusion/blob/26b36d15803eb30edfa1db08290c0fd8d247c42c/README.md) | <!-- identity-hygiene: public-contract -->
| 56 | `0x0eb3a705fc54725037cc9e008bdede697f62f335` | ATOM | Cosmos Token | 18 | [bnb-chain/bcfusion](https://github.com/bnb-chain/bcfusion/blob/26b36d15803eb30edfa1db08290c0fd8d247c42c/README.md) | <!-- identity-hygiene: public-contract -->
| 56 | `0x1fa4a73a3f0133f0025378af00236f3abdee5d63` | NEAR | NEAR Protocol | 18 | [bnb-chain/bcfusion](https://github.com/bnb-chain/bcfusion/blob/26b36d15803eb30edfa1db08290c0fd8d247c42c/README.md) | <!-- identity-hygiene: public-contract -->
| 56 | `0xbf7c81fff98bbe61b40ed186e4afd6ddd01337fe` | EGLD | Elrond | 18 | [bnb-chain/bcfusion](https://github.com/bnb-chain/bcfusion/blob/26b36d15803eb30edfa1db08290c0fd8d247c42c/README.md) | <!-- identity-hygiene: public-contract -->
| 56 | `0x13616f44ba82d63c8c0dc3ff843d36a8ec1c05a9` | AVA | Travala.com Token | 18 | [bnb-chain/bcfusion](https://github.com/bnb-chain/bcfusion/blob/26b36d15803eb30edfa1db08290c0fd8d247c42c/README.md) | <!-- identity-hygiene: public-contract -->
| 56 | `0xca3f508b8e4dd382ee878a314789373d80a5190a` | BIFI | beefy.finance | 18 | [beefyfinance/beefy-docs](https://github.com/beefyfinance/beefy-docs/blob/96aad728060eaf1e11a111453795743e8f825bcb/ecosystem/bifi-token/README.md) | <!-- identity-hygiene: public-contract -->
| 56 | `0xfa54ff1a158b5189ebba6ae130ced6bbd3aea76e` | SOL | Wrapped SOL | 9 | [wormhole-foundation/wormhole-connect](https://github.com/wormhole-foundation/wormhole-connect/blob/267c9a649c74097cdbf5096d1d37cb45e7695a5b/src/config/mainnet/wrappedTokens.ts) | <!-- identity-hygiene: public-contract -->

## Add a token

1. Read its name, symbol and decimals from the contract.
2. Find the address in a source of the project. A token list, a price site or
   a search result is not enough.
3. Add it to `LEGIT_OVERRIDES`, to `test/fixtures/spam-filter/allowed.json` and
   to the table above. `test/spam-filter.mjs` compares the three.

## Known gaps

On 2 January 2027 the filter ran over the tokens that CoinGecko lists on six
chains, with the names read from the contracts. These real tokens are still left
out, and are part of the count that the portfolio shows:

- **No address found in a source of the project:** SLP (0 decimals), FLOCK,
  CDCETH, and SOL and TRX as issued on BNB Chain.
- **Tokenized stocks and funds** with a name over 64 characters, or a company
  name such as "Amazon.com".
- **Tokenized company shares** with 0 decimals.
- **Vault and pool shares** with a symbol over 12 characters, such as Aave's
  and Yearn's.
- **Smaller projects** that are named after their site, such as "88mph.app".

The last four are whole groups. A rule fits them better than a list of
addresses, and a looser rule needs its own check against phishing tokens.
