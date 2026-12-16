## Unreleased — Wallet overview: a failed portfolio upstream reads as partial, not a crash (#138)

- When `/api/portfolio` fails, the on-chain fallback returns a snapshot marked
  `partial` instead of throwing on an undefined variable, so the overview can
  say the data is partial rather than show an error or an empty wallet.
