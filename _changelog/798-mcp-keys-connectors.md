## Unreleased — Read-only MCP server, scoped developer keys and connector records on the /api/v2 resolver (#798, #800, #867–#870)

- **Recovered.** S15's keys, consent grants, MCP Worker, portfolio tools, host records, desktop reference client and offline packet were stranded on a branch after #874 merged. They are now ported to the `/api/v2` resolver of #797 (PR #898), which is injected, never duplicated. MCP structured content equals the REST body byte for byte, and this was checked against #898's real resolver as well as the contract double.
- **Keys (#798).** `tenantResolver()` supplies `handleRatingsV2`'s `tenant`.
  - Least-privilege kinds and books; header-only bearer; a lost counter fails closed.
  - Rotate and revoke now need a key admin of the key's own tenant, and anyone else gets `not_found` (S12 criterion 23).
- **MCP (#800, #867).**
  - External hosts get `not_available` for every refusal that could reveal another tenant's subject, report or book.
  - The server refuses an AI, ledger or payment dependency.
  - Every tool declares scope, data budget, status, coverage, cutoff, revision and provenance.
  - The versioned contract is `docs/api/v2/mcp-tools.schema.json`, with a drift check.
- **Compatibility (#868, #869).** Protocol-path results are recorded separately from real-host verification. No real ChatGPT, Claude or local client has been connected, and every real host client version is "not tested".
- **Not deployed.** Nothing is routed, bound or published. Persisting grants and revocations waits on a migration slot.
