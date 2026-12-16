# Read-only MCP server (#800). Proposed, not deployed

Code: `worker/mcp/server.js` (the server) and `worker/lib/mcp-grants.js` (consent).
Tests: `test/mcp-server.mjs`. `wrangler.jsonc` does not reference this entry, so nothing here is published.

## What a host can do

| Tool | Scope | Returns | Never returns |
|---|---|---|---|
| `get_rating` | `rating:read` | the `/v2/ratings` body: decimal string or null with reason, scale, direction, as-of, revision, evidence pointer | address, owner identity, notes |
| `get_evidence` | `evidence:read` | the `/v2/evidence` body: block, inputs, exclusions, digest | other books' evidence, non-final evidence |
| `stress_position` | `stress:run` | the `/v2/stress` body: one shock between −95% and 0, HF, baseline, assumptions | trades, orders, transactions |
| `get_report_status` | `report:status` | `report_id`, `status`, `version` | report content, files, advisor notes, client identifiers |

There is no export, signing, lending, trading or write tool. A host request
cannot change a grant, a publication or a customer permission. Methods such
as `grants/update` and tools such as `set_permission` are rejected, and the
test checks that the state is unchanged afterwards.

## Consent

- **Public only by default.** A new grant has no book, so it can read public asset and protocol ratings only.
- **Book access is opt-in.** One book at a time, one scope per tool, with an expiry of at most 90 days.
- **Preview first.** Before confirming, the user sees each tool, the exact outgoing fields (`OUTGOING_FIELDS`) and what is never shared. The test checks every returned key against this preview.
- **Cancelling** a proposal issues nothing.
- **Revoking** takes effect on the next request.
- **Strict tenants** cannot grant an external host. A tenant that turns strict blocks its existing external grants at once.
- **The activity log** records the time, grant, host, tool, outcome and an opaque reference only: no token, subject id or values.

## Protocol

- **Transport.** Streamable HTTP, `POST /mcp`, with JSON-RPC 2.0 JSON responses. GET (the server-initiated stream) returns 405.
- **Discovery.** OAuth protected-resource metadata at `/.well-known/oauth-protected-resource`. A missing or invalid token gets 401 with `WWW-Authenticate: Bearer resource_metadata=…`. A missing tool scope gets 403 with `error="insufficient_scope"`.
- **Protocol versions** offered: 2025-11-25, 2025-06-18 and 2025-03-26. An unsupported `MCP-Protocol-Version` header gets 400.
- **Origin.** A browser `Origin` that isn't on the allow-list gets 403.

Tokens come from an OAuth authorization server that this change does not build. Neither the user nor the host ever puts an API key in a chat.

## Compatibility

Nothing below was run against a real host. Every row stays **unverified** until someone records a session against the fixture server with its date, host version and device.

| Host | Protocol version | Device | Connect | Ask | Revoke | Status |
|---|---|---|---|---|---|---|
| ChatGPT (connectors / apps) | 2025-06-18 expected | web, desktop | not run | not run | not run | unverified |
| ChatGPT | — | iOS / Android | not run | not run | not run | unverified |
| Claude (custom connector) | 2025-06-18 or 2025-11-25 expected | web, desktop | not run | not run | not run | unverified |
| Claude | — | iOS / Android | not run | not run | not run | unverified |
| Generic client (MCP Inspector or an SDK) | any listed | desktop | fixture only (`test/mcp-server.mjs`) | fixture only | fixture only | unverified |

## Owner steps before any deployment

1. Choose and approve an authorization server (Cloudflare `workers-oauth-provider` or similar). The owner registers it; no secret goes in the repo.
2. Write a separate Wrangler config for this entry, using its own name and route. It gets no D1 write binding.
3. Choose the real hosts and redirect URIs and set `allowedOrigins`.
4. Run the compatibility rows above and record the results here.
5. Get release approval as #715 requires. This ticket grants none.
