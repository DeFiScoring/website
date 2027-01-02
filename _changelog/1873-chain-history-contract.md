## Unreleased — Propose a contract for chain history (#1873)

Documents and one offline suite. No service, route, key, price or setting.

- `docs/api/chain-history/` describes read-only REST paths and a JSON-RPC subset
  for chains 1, 10, 8453, 42161 and 137: coverage per method, blocks,
  transactions, receipts, logs and transfers.
- It tells apart what does not exist, what is not covered, what is not final,
  what a reorganization replaced, and too many requests. A refusal is never
  charged.
- History that is stored but that no second source has checked is a gap
  (`not_checked`). It is not served. This default is open for the owner.
- A customer can repeat a request under an `Idempotency-Key` and pays once.
  Billing, a full service and a service that is off have codes of their own.
- A page says when more follows. A short or empty page with a cursor is not an
  answer yet, and names no range.
- Error answers, examples and a client to copy come from a fixture service that
  runs offline.
- `/api/v1` and the `/v2` sandbox are unchanged.
