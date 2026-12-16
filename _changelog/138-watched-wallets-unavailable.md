## Unreleased — Watched wallets and wallet overview: a failed read says Unavailable or Partial, never empty, $0 or "no activity" (#138, #226)

- `/dashboard/watchlist/` showed "No watched wallets yet" when `GET /api/watched-wallets` failed (500, 503, a body without `entries`, or a network error). It now shows an "Unavailable" alert that says the list is not empty, with a keyboard-reachable "Try again". A real empty list, a never-scanned wallet ("no scan yet") and the signed-out prompt are unchanged. `test/states-a11y.cjs` covers each case at 390px, 1280px and 200% zoom; 30 of its new checks fail on the previous page.
- `/research/watchlists/` linked the unbuilt `/dashboard/watchlist.html`; it now links `/dashboard/watchlist/`, and `test/site-build.mjs` no longer allows any dead internal link.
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
