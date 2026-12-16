## Unreleased — Wallet overview: failed reads say Partial or Unavailable, never $0, a dash or "no activity" (#138)

- When every chain fails, Portfolio Value, Open Positions and Active Alerts
  read "Unavailable" instead of "$0.00" and "0". With 2 of 5 chains failed the
  value carries "Partial · 2 of 5 chains unavailable"; a verified empty wallet
  reads "No holdings".
- The stats row is `aria-busy` while loading, and no card is left on its
  placeholder dash afterwards. Watched Wallets says Unavailable or Signed out
  when the quota call fails.
- An unreachable alerts backend no longer counts as zero alerts.
- When the score service and the chain reads both fail, the credential says
  "Score unavailable" instead of "this wallet has no on-chain activity".
- The score trend note uses the shared Unavailable state when the chart
  cannot be drawn.
- The pull-request template points contributors to `docs/state-vocabulary.md`.
- When `/api/portfolio` fails, the on-chain fallback returns a snapshot marked
  `partial` instead of throwing on an undefined variable, so the overview can
  say the data is partial rather than show an error or an empty wallet.
