## Unreleased — Wallet sign-in names a known chain (#238)

- A wallet sign-in or wallet link whose message names a chain the service does
  not know is refused (`401 unsupported_chain`) before its nonce is spent. The
  site itself always signs with chain 1, so nobody using it is affected.
