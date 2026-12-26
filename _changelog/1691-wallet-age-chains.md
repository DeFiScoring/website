## Unreleased — Wallet scores: an answer nobody gave is no longer taken for one (#1691)

- A wallet's age is asked again when the block explorer is busy. When some chains still do not answer, the age is a lower bound: it says "at least" and names them. When no date is known, the age counts as not read and no longer as "no history".
- Contract reads ask the operator's own node before the block explorer, and a refusal is an error and no longer the contract's answer.
- A token balance or a token's details that nobody could read make the balances a failed input. Before, the token was left out or taken to have 18 decimals.
- A refused read of a Compound loan no longer counts as "no loan", so the liquidation alert is not silent because of it.
- An empty wallet is told what could not be read. If no balance could be read on any chain, the answer is `data_unavailable`.
- If you watch a wallet, you may get one score alert after this release because we corrected an account age that was too low. Nothing happened in the wallet.
- For operators: a score is stored only with `ALCHEMY_KEY`, or with `MORALIS_KEY` and the four nodes in `SECRETS.md`. Deploy first, then set the key.
- The wallet score model stays at version 2026.11.
