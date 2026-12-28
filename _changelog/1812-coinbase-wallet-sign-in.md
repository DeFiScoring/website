## Unreleased — Fix Coinbase Wallet sign-in on Base (#1812)

- Wallet sign-in and linking use the network selected in your wallet. If you change networks during sign-in or choose an
  unsupported network, the page explains how to retry.
- When a wallet declines, is locked or still has a request open, the account page, the wallet menu and the first-run
  dialog say so and what to do next. The wallet menu had called some of these a problem on our side.
- Tests: `test/s38-ui-fixes.cjs` signs through a synthetic wallet instead of replacing the signing function, with seven
  more checks. `test/flow.mjs` signs in on every supported network and refuses another wallet's signature.
- The dashboard no longer loads a tab strip script and its styles, which no page used. The home page stays within its
  approved size.

No migration. Signature, network, nonce and account checks on the server are unchanged.
