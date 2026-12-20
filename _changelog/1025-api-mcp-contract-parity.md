## Unreleased — Verify the landed ratings and MCP contracts (#797, #798, #799, #800, #1025)

- REST and MCP share the rating, evidence and stress input definitions. The tests check the generated contracts against one another and compare historical stress responses over the two adapters.
- Fixture checks cover request byte limits, scoped credential and consent changes, metered report status, batch retrieval and independent tenant event receipts.
- The three distribution PRs named in #1025 are already merged. The canonical ratings resolver and OpenAPI document stay in use. Service wiring and host qualification remain pending.
