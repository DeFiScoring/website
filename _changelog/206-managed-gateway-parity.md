## Unreleased — The managed gateway reader matches the simulator on exported data (#206, #212, #215)

- Data exported from the fixture chain now drives the production gateway reader over JSON-RPC. Its answers equal the simulator's and the HTTPS adapter's on every finalized read.
- A changed balance, nonce, block hash or missing log is reported as a difference.
- The node acceptance suite now includes the managed gateway in its first outcome, in place of a "not applicable yet" marker. The suite as a whole is still not ready.
- Tests and documentation only. No live gateway was called.
