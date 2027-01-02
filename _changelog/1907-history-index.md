## Unreleased — Chain History API: indexes and pages, on invented blocks (#1907, #1880, 2 January 2027)

- **New builder and reader** in `tools/history/` for transactions by hash, transfers by address and logs. A query that touches a missing block is refused, and the pages of one query never mix two states of the chain.
- No service uses it. No binding, route, migration or stored data. Design and measurements: `docs/architecture/history-index.md`.
