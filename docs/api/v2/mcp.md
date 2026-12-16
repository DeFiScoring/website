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

## Portfolio reads (#867–#870, added 2026-12-16). Proposed, not deployed

The server offers these six tools only when it is built with a portfolio store (`deps.portfolio`). The code is in `worker/mcp/portfolio-tools.js`.

| Tool | Scope | Data units | Returns |
|---|---|---|---|
| `list_portfolios` | `portfolio:read` | 1 | Book aliases, revision and cutoff (paged) |
| `get_portfolio_snapshot` | `portfolio:read` | 2 | Holdings by alias, supported subtotal, unsupported holdings, per-scope loan health, flow P&L, correction status |
| `compare_risk_models` | `models:compare` | 2 | Two scenarios already computed. Incompatibilities are listed instead of a comparison; nothing is computed on demand |
| `get_trade_flows` | `flows:read` | 1 | Classified flows by alias (paged) |
| `compare_source_claims` | `claims:read` | 1 | Claim classes, with disagreements and both values (never averaged) |
| `get_analysis_receipt` | `receipts:read` | 1 | Receipt lines and total, for the payer owner or finance role only, never the analysis text |

Every result carries `status`, `coverage`, `cutoff`, `revision`, `provenance` and `data_budget`.

The grants these tools use (`proposeGrant` in `worker/lib/mcp-grants.js`) are built as follows:
- **Binding.** A grant is tied to `purpose: portfolio_review`, one or more named books, a `revision` (`latest` or a pinned id) and a recipient (the host).
- **Checks on every call.** Holder, tenant, client restriction, revision pin, staleness and the data quota are checked again on each call. An old cursor belongs to one grant and recovers nothing after access changes.
- **Typed results.** These are `stale_evidence`, `data_quota_exhausted`, `restricted_client`, `access_withdrawn`, `denied_book`, `not_payer` and `scenario_not_computed`. None of them starts a run, makes a purchase, asks for approval or falls back to another provider.
- **No inference access.** No AI binding, usage ledger or payment dependency reaches the server. `test/mcp-portfolio.mjs` (42 checks) asserts that the inference ledger and the AI binding are untouched across reads, pages and retries.

Host qualification (#868) lives in `worker/lib/mcp-hosts.js`:
- **Records.** Each one gives the platform, plan, workspace policy, client and protocol revision, OAuth profile, model location and test date.
- **Mock-verified.** ChatGPT web, Claude web and Claude desktop (recorded as a remote host behind a desktop interface) passed the fixture protocol path only.
- **Unverified.** Mobile setup and every real account. Mobile gets a hand-off to desktop or web.
- **Setup cards.** Each card previews the exact fields and books that leave, shows zero hosted inference and possible host fees, and claims no endorsement. A strict tenant gets no enable path. Withdrawing one host's grant leaves the others working.
- **Tests:** `test/mcp-hosts.mjs` (31).

Desktop agent (#869):
- **Reference client.** `scripts/mcp-test-client.mjs` uses outbound HTTPS only, opens no port, runs no model, has no fallback, and gets its token from a provider callback.
- **Typed outcomes.** `network_unavailable`, `renewal_failed`, `unsupported_protocol_version`, `capability_missing`, `denied` and `revoked`.
- **LM Studio:** unverified, with no run recorded.
- **Tests:** `test/mcp-desktop-client.mjs` (17).

Offline packet (#870):
- **Builder.** `worker/lib/offline-packet.js`. Client name, notes, addresses and authentication material are excluded by default. A tenant export denial overrides user preference. A warning says the file cannot be recalled, and no signature is needed for personal export.
- **Reader.** `scripts/offline-reader.mjs` imports only `node:crypto` and `node:fs`. It checks the digest before showing anything, then recomputes the subtotal, the breached loan, the P&L and the unsupported holding. It reports `invalid_digest`, `unknown_version`, an `unverified` issuer and `historical` or `expired` distinctly.
- **Tests:** `test/offline-packet.mjs` (21).

**Not done (owner or design):**
- real host accounts and plans;
- OAuth authorization server and deployment config;
- issuer signing keys;
- phone and desktop frames and #833 evidence (Claude Design).

## Owner steps before any deployment

1. Choose and approve an authorization server (Cloudflare `workers-oauth-provider` or similar). The owner registers it; no secret goes in the repo.
2. Write a separate Wrangler config for this entry, using its own name and route. It gets no D1 write binding.
3. Choose the real hosts and redirect URIs and set `allowedOrigins`.
4. Run the compatibility rows above and record the results here.
5. Get release approval as #715 requires. This ticket grants none.
