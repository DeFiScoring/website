## Unreleased — Propose a contract for chain history (#1873)

Documents and one offline suite. No service, route, key, price or setting.

- `docs/api/chain-history/` describes read-only REST paths and a JSON-RPC subset
  for chains 1, 10, 8453, 42161 and 137: coverage per method, blocks,
  transactions, receipts, logs and transfers.
- It tells apart what does not exist, what is not covered, what is not final,
  what a reorganization replaced, and too many requests. No error is charged.
- Error answers, examples and a client to copy come from a fixture service that
  runs offline.
- `/api/v1` and the `/v2` sandbox are unchanged.
