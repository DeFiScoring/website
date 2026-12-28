# Read-only MCP server (#800). Proposed, not deployed

Code: `worker/mcp/server.js` (the server) and `worker/lib/mcp-grants.js` (consent).
Tests: `test/mcp-server.mjs`. `wrangler.jsonc` does not reference this entry, so nothing here is published.

## What a host can do

| Tool | Scope | Returns | Never returns |
|---|---|---|---|
| `get_rating` | `rating:read` | the `/v2/ratings` body: decimal string or null with reason, scale, direction, as-of, revision, evidence pointer | address, owner identity, notes |
| `get_evidence` | `evidence:read` | the `/v2/evidence` body: block, inputs, exclusions, digest | other books' evidence, non-final evidence |
| `stress_position` | `stress:run` | the `/v2/stress` body: one shock between −95% and 0, optional UTC cutoff, HF, baseline, assumptions | trades, orders, transactions |
| `get_report_status` | `report:status` | `report_id`, `status`, `version` | report content, files, advisor notes, client identifiers |

There is no export, signing, lending, trading or write tool. A host request
cannot change a grant, a publication or a customer permission. Methods such
as `grants/update` and tools such as `set_permission` are rejected, and the
test checks that the state is unchanged afterwards.

## Consent

- **Public only by default.** A new grant has no book, so it can read public asset and protocol ratings only.
- **Book access is opt-in.** One book at a time, one scope per tool, with an expiry of at most 90 days.
- **Preview first.** Before confirming, the user sees each tool, the exact outgoing fields (`OUTGOING_FIELDS`) and what is never shared. The test checks every returned key against this preview.
- **Cancelling** is restricted to the proposal owner. An expired proposal or grant cannot issue a token.
- **Revoking** takes effect on the next request.
- **Restoring a backup keeps revocations.** Each revocation is written to an append-only journal kept apart from the grant backup (`snapshotGrants`). `restoreGrants` re-applies the journal, so a host revoked after the backup stays denied, and it refuses to run without the journal (`revocations_unavailable`). `test/cross-channel.mjs` checks this. The store is in memory for now: a durable D1 store needs a migration slot (requested on #200). S12 gap 28 covers Pro links and D1 consent rows and remains open.
- **One resource per grant store.** A store is bound to the first MCP resource that uses it. A second server with another resource URL is refused at start-up, so a token issued for one can't be used at the other.
- **Data rights** are the REST rules, plus any rule for the receiving host. See [Data rights on every channel](README.md#data-rights-on-every-channel).
- **Strict tenants** cannot grant an external host. A tenant that turns strict blocks its existing external grants at once.
- **A grant ends with the access of the person who gave it.** The caller supplies `mayRead({ tenant, user, book })`, asked on every request. Someone who left the account gets 401 `permission_lost`. Someone who left one book keeps public ratings and loses that book. A failing check, or any answer other than `true`, refuses, and the server does not start without one.
- **The activity log** records the time, grant, host, tool, outcome, field count and an opaque reference only: no token, subject id or values. Attempts with a revoked, expired or strict-blocked grant are logged against that grant, so its owner can see them. The field count is the number of top-level fields the host received; every refusal logs 0. Entries are kept for 90 days, the longest grant, then deleted: every write and every read of the log removes older entries first.
- **Masked refusals for external hosts.** `not_found`, `denied_book`, `cross_book_evidence` and `unsupported_kind` reach an external host as a single code, `not_available`. Another tenant's subject, book or report therefore answers exactly like one that doesn't exist (S12 criteria 23–24). The activity log keeps the real code for the operator.

## Developer keys (#798)

- **Rotate and revoke need a key admin of the key's own tenant.** The caller supplies `isKeyAdmin(tenant, actor)`. Anyone else gets `not_found`, exactly like a nonexistent key, and nothing changes. Quota, expiry and restore rules are in [Keys and quota](README.md#keys-and-quota). A missing or throwing callback refuses; there is no default allow (S12 criterion 23). `test/dev-keys.mjs` covers cross-tenant revoke and rotate, the missing and throwing callbacks, and the tenant admin.

## Protocol

- **Transport.** Streamable HTTP, `POST /mcp`, with JSON-RPC 2.0 JSON responses and an 8,192-byte request-body limit. GET (the server-initiated stream) returns 405.
- **Discovery.** OAuth protected-resource metadata at `/.well-known/oauth-protected-resource`. A missing or invalid token gets 401 with `WWW-Authenticate: Bearer resource_metadata=…`. A missing tool scope gets 403 with `error="insufficient_scope"`.
- **Protocol versions** offered: 2025-11-25, 2025-06-18 and 2025-03-26. An unsupported `MCP-Protocol-Version` header gets 400.
- **Origin.** A browser `Origin` that isn't on the allow-list gets 403.

Tokens come from an OAuth authorization server that this change does not build. Neither the user nor the host ever puts an API key in a chat.

**Versioned contract.** `docs/api/v2/mcp-tools.schema.json` (`defiscoring-mcp/1`) is generated by `node scripts/mcp-schema.mjs --write` from the server code. It lists all 10 tools with their scope, closed input schema, outgoing fields and read-only annotation, plus the masked refusals. `test/mcp-server.mjs` fails if the committed file drifts from the code.
The same suite compares the three inputs shared with OpenAPI. Report status uses the same read quota as ratings, evidence, and stress. It is the customer's daily allowance, shared by all their connections and API keys.

**No paid inference.** `createMcpServer` throws if it is given an `AI`, `ai`, `inference`, `ledger`, `payments` or `billing` dependency. A read-only connector cannot start paid work.

## Compatibility

The steps and the blank receipt for a real run are in [host-runs.md](host-runs.md). Nothing below was run against a real host. Every row stays **unverified** until someone records a session against the fixture server with its date, host version and device.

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
| `list_portfolios` | `portfolio:read` | 1 | Approved book aliases, pinned revisions, cutoffs and freshness (paged) |
| `get_portfolio_snapshot` | `portfolio:read` | 2 | Holdings by alias, supported subtotal, unsupported holdings, per-scope loan health, flow P&L, correction status |
| `compare_risk_models` | `models:compare` | 2 | Two scenarios already computed. Incompatibilities are listed instead of a comparison; nothing is computed on demand |
| `get_trade_flows` | `flows:read` | 1 | Classified flows by alias (paged) |
| `compare_source_claims` | `claims:read` | 1 | Claim classes, with disagreements and both values (never averaged) |
| `get_analysis_receipt` | `receipts:read` | 1 | Receipt lines and total, for the payer owner or finance role only, never the analysis text |

**Outages.** When the source has not been confirmed for 15 minutes, the portfolio tools answer `stale_evidence` with no figure, as the rating tools do. Nothing is called current in that time.

Each structured data result includes `status`, `coverage`, `cutoff`, `revision`, `provenance` and `data_budget`. Fields that do not apply are null or empty. Access refusals use the MCP tool error envelope. External hosts receive `not_available` for masked refusals.

- Portfolio consent specifies `purpose: portfolio_review`, the recipient and one concrete revision per selected book. Pass a `revision` for a single book or a `book_revisions` map for selected books. Existing portfolio grants that follow `latest` require new consent. Publication of a correction leaves a grant on its original revision and marks that snapshot `superseded`.
- The server rechecks grants, account rights, book access, source sharing policy and payer roles after the data counter returns. Cursors expire after ten minutes and carry page boundaries scoped to the grant, recipient and frozen view. If the set of visible books changes, restart listing from its first page.
- Flows, claim findings and scenario records belong to their frozen revision. Comparison checks the stored snapshot, membership, cutoff, price basis and method. An incompatible result names the mismatch and withholds both sides. Claim findings use the producer's origin-aware results. Source withdrawal withholds a dependent aggregate or the affected claim finding.
- `stale_evidence` withholds stale book facts. The list can still display an approved alias and stale cutoff. `data_quota_exhausted` includes the counter's retry interval when available. `data_quota_unavailable`, `evidence_unavailable` and `result_exceeds_budget` withhold the affected records. Each accepted page and retry uses the tool's published data units. Reads consume zero inference and have no purchase, approval, order or provider fallback.
- The fixture adapter supplies immutable revision records, preapproved aliases, current `accountKindFor(tenant, user)` and `canShareSource({tenant, book, revision, recipient, source})` decisions, and current tenant-scoped receipt and payer-role records. The data counter's `consume({grant_id, units})` accepts a synchronous result or a promise. Durable storage, live OAuth recipient authentication and third-party host qualification remain outside this fixture verification.

### #867 fixture verification

The synthetic inputs are in `test/fixtures/portfolio/book.mjs`. The tests use the MCP transport, the plan rights decision from #856, the model compatibility rules from #851, and a frozen source disagreement produced with #854's conflict table. The ratings-only transport and revocation behavior from #800 are covered by `test/mcp-server.mjs`.

| Fixture input | Expected and observed in `test/mcp-portfolio.mjs` |
|---|---|
| North at `pr-north-2` | Subtotal USD 18,000.00, unsupported holding H-04, breached health factor 0.8000, flow-adjusted P&L USD 150.00. Private nested fields were omitted. |
| Baseline and precomputed ETHX shock | Health factor 1.2500 → 1.0625 for W1 and 0.8000 → 0.6800 for W2. A different cutoff, price basis or method suppressed the numeric sides. |
| Historical pin `pr-north-1` | The list and snapshot named the historical revision. The flow page returned F-0 and the claim returned 0.8500. The receipt for `pr-north-2` was withheld. |
| ETHX claims at `pr-north-2` | Both USD 2,500.00 and USD 2,440.00 remained visible as disputed values. Withdrawing the alternate source removed the disputed finding and marked claim coverage partial. |
| Payer and grant access changes | Revoked grants and withdrawn payer roles withheld facts even when access changed during quota metering. An earlier cursor returned no rows after a book withdrawal. |
| All six tools, incompatible comparison, paging and retry | Exactly 14 data units, zero inference ledger or AI activity. Stale and depleted states returned typed results. |

Host qualification (#868) lives in `worker/lib/mcp-hosts.js`:
- **Two separate facts per row.** `state` records the protocol path against the fixture server. `host_verified` records whether a real installation was connected, and it is `false` everywhere. `client_version` is "not tested" for every real host. The setup card shows both.
- **Records.** Each one gives the platform, plan, workspace policy, client and protocol revision, OAuth profile, model location and test date.
- **Mock-verified.** ChatGPT web, Claude web and Claude desktop (recorded as a remote host behind a desktop interface) passed the fixture protocol path only.
- **Unverified.** Mobile setup and every real account. Mobile gets a hand-off to desktop or web.
- Each host has its own setup card, consent, grant, data usage and disclosure receipts. The loopback Connections route runs protected-resource discovery, a simulated OAuth authorization-code exchange with PKCE, and the actual read-only MCP transport. A strict tenant gets no approval path. The fixture records a zero-field receipt for denied reads and a separate grant for reconnect. [#833 fixture evidence](../../design/issue-713/connections/README.md)
- Protocol checks run in `test/mcp-hosts.mjs`. Browser, keyboard and reflow checks run in `scripts/validation/connections-browser.mjs`.

Desktop agent (#869):
- The desktop reference uses protected-resource discovery and a scoped native OAuth callback. It sends requests to the approved HTTPS Worker, runs no model and opens no local listener. The fixture checks authorized aliases, one snapshot and flow page, and two frozen scenarios. [Desktop adapter](../../../scripts/mcp-desktop-integration.mjs)
- Network loss, failed renewal, missing capability, protocol mismatch, stale evidence, access denial and revocation have explicit outcomes. Offline use follows the separate file export policy. The LM Studio template accompanies the reference integration and remains unverified. [Setup, compatibility and #833 evidence](../../design/issue-713/connections/own-agent/README.md)

Offline packet (#870):
- The optional personal JSON format uses the same book and source entitlement as Pro JSON export. Tenant denial prevents a new download. The packet contains an approved snapshot and excludes internal notes, wallet addresses and credentials. [Field dictionary and permissions](../../data-contracts/offline-packet.md)
- The CLI and browser readers verify the checksum locally and reconstruct the published values. They distinguish an unverified issuer, a changed file, a different schema and historical or expired evidence. [Local verification and #833 evidence](../../design/issue-713/connections/own-agent/offline-export/README.md)

**Not done (owner or design):**
- real host accounts and plans;
- OAuth authorization server and deployment config;
- issuer signing keys;
- live candidate browser, device and reviewer evidence for #833.

## Owner steps before any deployment

1. Choose and approve an authorization server (Cloudflare `workers-oauth-provider` or similar). The owner registers it; no secret goes in the repo.
2. Write a separate Wrangler config for this entry, using its own name and route. It gets no D1 write binding.
3. Choose the real hosts and redirect URIs and set `allowedOrigins`.
4. Run the compatibility rows above and record the results here.
5. Get release approval as #715 requires. This ticket grants none.
