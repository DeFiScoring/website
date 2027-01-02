## Unreleased — Repairs to the chain reader's fallbacks and limits (#1716, #1717, #1718, #1720)

The chain reader is off by default, and with it off nothing changes.

- Requests to Etherscan and Moralis through the reader count against the caller's
  allowance.
- Without an `RPC_URL_<chainId>`, Morpho positions fall back to Etherscan when the
  reader fails.
- Switching the reader off and on again no longer repeats old approval alerts.
- After a long failure a wallet returns to scans of final blocks. Before, it stayed
  on the old scan for good.
- A final block whose hash changed is named in the log.
