## Unreleased — Proposed database storage for API keys, assistant connections, quota, batches and event receipts (#867, #797, #798, #799, #800)

- `worker/lib/distribution-store-d1.js` keeps these in D1. Confirming, rotating,
  counting, billing and delivering each happen once, also when requests arrive together.
- The MCP server can read a connection from the database before every check, so one that
  ends during a call returns nothing. A read that cannot be counted is not answered.
- Ended keys and connections stay ended after a restore, from a separate journal.
- Nothing is live: the tables are a proposal in `docs/data-contracts/`, not a migration,
  and no route uses the module.
