## Unreleased — Wallet scores: an answer nobody gave is no longer taken for one (#1691)

- A wallet's age is asked again when the block explorer is busy. When some chains still do not answer, the age is a lower bound: it says "at least" and names them. When no date is known, the age counts as not read and no longer as "no history".
- Contract reads ask the operator's own node before the block explorer, and a refusal is an error and no longer the contract's answer.
- A token balance or a token's details that nobody could read make the balances a failed input. Before, the token was left out or taken to have 18 decimals.
- An answer without a balance is a failed read and no longer 0. Decimals that a source does not give are read from the token's contract. A token whose contract has none is left out.
- The older `/onchain/` route gives no wallet age when it cannot know it (it said 0, or the age of the 100th newest transaction), and counts the tokens it could not read (`tokens_unread`).
- A refused read of a Compound loan no longer counts as "no loan", so the liquidation alert is not silent because of it.
- An empty wallet is told what could not be read. If no balance could be read on any chain, the answer is `data_unavailable`.
- If you watch a wallet, you may get one score alert after this release because we corrected an account age that was too low. Nothing happened in the wallet.
- For operators: a score is stored only with `ALCHEMY_KEY`, or with `MORALIS_KEY` and the four nodes in `SECRETS.md`. Deploy first, then set the key.
- For operators: `scripts/provider-config-check.mjs` says from the names of the secrets alone whether a whole score can be stored.
- The wallet score model stays at version 2026.11.
