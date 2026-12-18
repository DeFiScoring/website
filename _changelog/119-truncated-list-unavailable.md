## Unreleased — A truncated provider list is unavailable, not complete (#119)

- Owner ruling (2026-12-18): a list whose answer says more pages exist is unavailable.
- `worker/lib/nft.js`: an Alchemy `pageKey`, Moralis `cursor` or Reservoir `continuation` fails that tier with reason `truncated`. The next tier is asked; if none answers in full, the chain is `unavailable` with `collections: null`. A truncated page is never labelled `observed` and never cached.
  - Before: the first page was returned and cached as the wallet's complete NFT list.
- `worker/lib/providers.js` `getErc20Balances`: an Alchemy `pageKey` fails the Alchemy tier, and Moralis, then Etherscan, are asked.
  - Before: the first page of token balances was returned as the full list.
- `test/provider-scenarios.mjs`: the four pagination cases now check the fixed behaviour, and their entries are retired from `test/known-failures.json` (9 → 5). Undoing the fix fails all four.
- Not changed: the reader's own caps (Alchemy ERC-20 at 100 tokens, the Etherscan tier at 8) still drop rows without saying so. They are a budget decision (#144).
