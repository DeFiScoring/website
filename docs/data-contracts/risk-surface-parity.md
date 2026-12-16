# Surface parity after recovery (I6 #807)

`worker/lib/risk/surface-parity.js` holds dated result versions in one store and renders them as a Pro file (rows), API v2 JSON and MCP text blocks. `readBack` parses each surface independently and `compare` checks the version, the as-of, the label, and every value and missing reason. After a recovery it is called with `expected_version` (from `expectedVersion` before the outage), so surfaces that agree on a stale restored version still fail. MCP values are JSON-encoded, so numbers keep their type and a value cannot forge the delimiter; an unavailable surface is a mismatch.

- `statusTool` returns state and counts only, never contents.
- `stall` suppresses live values on every surface (`missing: source_stalled`). Historical renders stay readable and are labelled `historical as of …`.
- `replaceBranch` retires versions computed on the dropped branch and records a dated correction chain.
- `restore(snapshot, revocationLog)` replays revocations over the backup, so a revoked client stays denied. A restore without the log is the failing control in the test.
- `metrics` reports API uptime, fresh-result availability, recovery time and data-loss window as separate numbers. `goNoGo` returns `no_go` on any unexplained mismatch and `pending_signoff` until a reviewer signs.

Prototype: `prototype/risk-pro/parity.html`.
