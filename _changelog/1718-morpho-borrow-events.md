## Unreleased — Morpho borrow events through the chain reader (#1718)

Nothing changes for users: the chain reader is off, and with it off every answer
keeps its bytes. No migration, binding or `wrangler.jsonc` change.

- The markets a wallet borrowed in are found through the chain reader when it is
  on, so all contract reads of the lending answer come from the named node.
- Only an endpoint that declares every event since the first block is asked.
  Any other endpoint, and any failure, leaves this one read to the present path.
- An event outside the asked filter is refused, whichever adapter gave it.
- A test runs a failing and a working request at the same time and shows that
  they share no reader, source name or log line.
- A note says that the node settings are still needed, and how to move from `RPC_URL_<chainId>`, `ETH_RPC_URL`,
  `ARB_RPC_URL` and `POLY_RPC_URL` to an enrolled endpoint (#212).
