## Unreleased — MCP activity log records how many fields left the account and keeps entries for 90 days (#800)

- Each entry in the read-only MCP server's activity log now has `fields`: the number
  of top-level result fields the host received. Every refusal, and every entry that is
  not a tool call, records 0. The log still holds no values, subject ids or tokens.
- `docs/api/v2/mcp.md` describes the field count. `test/mcp-server.mjs` checks that it
  equals the keys returned, is 0 on refusals and is present on every entry.
- Activity entries are kept for 90 days, the longest grant, then deleted. Every write
  and every read of the log removes older entries first, so an expired entry can't be
  read even when nothing new is logged. `listActivity` returns one user's entries,
  newest first. The log is still in memory: a durable store will need the same rule
  as a scheduled delete.
- Owner decisions S06-2 and S06-4 (18 Dec 2026). The #727 design boards already showed
  the count and the 90-day retention.
