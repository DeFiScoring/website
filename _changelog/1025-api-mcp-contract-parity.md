## Unreleased — Verify the landed ratings and MCP contracts (#1025, #797, #798, #799, #800)

- REST and MCP share the rating, evidence and stress input definitions. The tests check the generated contracts against one another and compare historical stress responses over the two adapters.
- Fixture checks cover request byte limits, scoped credential and consent changes, metered report status, batch retrieval and independent tenant event receipts.
- The end-to-end connector test supplies explicit fixture quote acceptance and a pinned price-book revision, then exercises MCP consent and revocation through the reference client.
- The three distribution PRs named in #1025 are already merged. The canonical ratings resolver and OpenAPI document stay in use. Service wiring and host qualification remain pending.
