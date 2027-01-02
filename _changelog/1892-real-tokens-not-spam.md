## Unreleased — Real tokens that look like spam are in the portfolio (#1892)

- The portfolio left out real tokens whose name contains a site address or a word such as "reward", for example YFI ("yearn.finance"), crvUSD, ETHFI, eETH and FARM. 42 contracts on six chains are now kept. They are allowed by chain and contract, so a copy with the same name at another address is still left out. Sources: `docs/data-contracts/spam-filter-allowlist.md`.
- The portfolio page says how many tokens were left out as likely spam, and that they are not in the total. `GET /api/portfolio` has the count in `hiddenTokenCount` and `hiddenTokenStatus`. Where the count is not known it is `null`, never `0`.
- The wallet score reads the same list. The score of a wallet that holds one of these tokens can go up or down at its next scan, because its value, its largest position and its number of active chains can change. The scoring model is unchanged.
