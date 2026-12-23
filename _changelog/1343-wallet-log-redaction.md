## Unreleased — Wallet addresses kept out of Worker logs (#1343)

- The scheduled alert scan no longer writes wallet addresses to the Worker
  log. A log line names a wallet by a short reference (`wal_` and 16 hex
  digits). The reference is the same each time, so lines can still be
  matched up, but it is a hash of a public address: anyone who already knows
  an address can still find its lines.
- An address that appears inside an error message is replaced the same way.
- A new test fails if any log call in the Worker passes a wallet or address
  value without the reference.
