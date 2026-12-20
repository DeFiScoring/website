## Unreleased — MCP activity log records how many fields left the account (#800)

- Each entry in the read-only MCP server's activity log now has `fields`: the number
  of top-level result fields the host received. Every refusal, and every entry that is
  not a tool call, records 0. The log still holds no values, subject ids or tokens.
- `docs/api/v2/mcp.md` describes the field count. `test/mcp-server.mjs` checks that it
  equals the keys returned, is 0 on refusals and is present on every entry.
- Owner decision S06-2 (18 Dec 2026). The #727 design boards already showed this count.
