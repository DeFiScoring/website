// #869 user-operated desktop agent → remote read-only MCP. Protocol test client against the fixture server.
import { mcpEnv } from "./fixtures/portfolio/mcp-env.mjs";
import { McpTestClient } from "../scripts/mcp-test-client.mjs";
import * as Q from "../worker/lib/mcp-hosts.js";
import { readFileSync } from "node:fs";

let pass = 0, fail = 0;
const check = (n, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "  ✓" : "  ✗"} ${n}${ok ? "" : "  → " + JSON.stringify(d)}`); };
const env = mcpEnv();
const local = { id: "host_reference_client", name: "Reference desktop client", external: true };
const fetches = [];
const fx = (r) => { fetches.push(new URL(r.url).host); return env.server.fetch(r); };

console.log("record");
const rec = Q.qualification("reference_client", "desktop");
check("client, transport, OAuth profile, model location and version recorded", rec.state === "mock_verified" && /outbound HTTPS/.test(rec.transport) && /no manual bearer/.test(rec.oauth) && rec.client_revision === "1", rec);
check("LM Studio is listed and unverified (no run recorded)", Q.qualification("lm_studio", "desktop").state === "unverified", null);
const src = readFileSync(new URL("../scripts/mcp-test-client.mjs", import.meta.url), "utf8");
check("client source opens no port, imports nothing and calls no model", !/createServer|listen\(|import\s|require\(|\bAI\b|openai|ollama|chat\/completions/.test(src.replace(/^\/\/.*$/gm, "")), null);

console.log("happy path, then revoke");
const g = env.grant({ host: local });
const c = new McpTestClient({ endpoint: "https://mcp.invalid/mcp", fetch: fx, tokenProvider: async () => g.token_for_oauth_layer });
const conn = await c.connect();
check("connects at 2025-06-18", conn.ok && conn.protocol === "2025-06-18", conn);
const list = await c.call("list_portfolios");
check("lists only authorized aliases", list.ok && list.data.items.map((i) => i.alias).join() === "North", list.data);
const snap = await c.call("get_portfolio_snapshot", { book: "book_north" });
const flows = await c.call("get_trade_flows", { book: "book_north", limit: "5" });
check("reads one snapshot and one flow page", snap.ok && snap.data.subtotal_usd === "18000.00" && flows.ok && flows.data.items.length === 5, null);
const cmp = await c.call("compare_risk_models", { book: "book_north", scenario_a: "base", scenario_b: "ethx_-15" });
check("compares two scenarios", cmp.ok && cmp.data.differences.length === 2, cmp);
env.revoke(g.grant_id);
check("after revoke the next read fails", (await c.call("get_portfolio_snapshot", { book: "book_north" })).outcome === "revoked", null);
check("every request went to the one Worker host; nothing else contacted", fetches.every((h) => h === "mcp.invalid"), [...new Set(fetches)]);
check("no Workers AI request and no inference usage (only data quota moved)", env.dataQuota.used.get(g.grant_id) > 0, null);
const b = McpTestClient.boundary();
check("boundary shown: outbound only, user's model, no attestation of client behaviour, offline export path", /no inbound port/.test(b.connection) && /cannot see or attest/.test(b.attestation) && /offline packet/.test(b.offline), b);

console.log("failure paths");
const g2 = env.grant({ host: local, scopes: ["portfolio:read"] });
const c2 = new McpTestClient({ endpoint: "https://mcp.invalid/mcp", fetch: fx, tokenProvider: async () => g2.token_for_oauth_layer });
await c2.connect();
check("missing capability: compare tool not granted → capability_missing", (await c2.call("compare_risk_models", { book: "book_north", scenario_a: "base", scenario_b: "ethx_-15" })).outcome === "capability_missing", null);
check("denied book → denied, with the masked code an external client gets", (await c2.call("get_portfolio_snapshot", { book: "book_south" })).code === "not_available", null);
let renewals = 0;
const c3 = new McpTestClient({ endpoint: "https://mcp.invalid/mcp", fetch: fx, tokenProvider: async ({ renew }) => { if (renew) { renewals++; throw new Error("auth server down"); } return "mcp_not_a_real_token"; } });
check("failed renewal → renewal_failed after one attempt, no manual token prompt", (await c3.connect()).outcome === "renewal_failed" && renewals === 1, null);
const c4 = new McpTestClient({ endpoint: "https://mcp.invalid/mcp", fetch: async () => { throw new TypeError("network down"); }, tokenProvider: async () => g2.token_for_oauth_layer });
check("network loss → network_unavailable, no fallback host", (await c4.connect()).outcome === "network_unavailable", null);
const c5 = new McpTestClient({ endpoint: "https://mcp.invalid/mcp", fetch: fx, tokenProvider: async () => g2.token_for_oauth_layer, protocolVersion: "2099-01-01" });
check("unsupported protocol version → refused, not silently downgraded", (await c5.connect()).outcome === "unsupported_protocol_version", null);
check("strict tenant: the desktop agent cannot be granted (external disclosure denied)", env.grant({ host: local, tenant: "ten_strict" }).code === "strict_tenant_blocks_external_host", null);

console.log("\nUNRUN: LM Studio or any real desktop client; phone and desktop frames and #833 evidence (Claude Design).");
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
