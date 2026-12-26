// #869 user-operated desktop agent → remote read-only MCP. Protocol test client against the fixture server.
import { mcpEnv } from "./fixtures/portfolio/mcp-env.mjs";
import { McpTestClient } from "../scripts/mcp-test-client.mjs";
import * as Q from "../worker/lib/mcp-hosts.js";
import { readFileSync } from "node:fs";
import { discoverDesktopResource, openDesktopSession } from "../scripts/mcp-desktop-integration.mjs";
import { desktopAgent } from "./fixtures/portfolio/desktop-agent.mjs";
import { PayerLedger } from "../worker/lib/usage-ledger.js";
import { readPacket } from "../scripts/offline-reader.mjs";

let pass = 0, fail = 0;
const check = (n, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "  ✓" : "  ✗"} ${n}${ok ? "" : "  → " + JSON.stringify(d)}`); };
const env = mcpEnv();
const local = { id: "host_reference_client", name: "Reference desktop client", external: true };
const fetches = [];
const fx = (r) => {
  fetches.push([r.url, r.redirect, r.credentials]);
  return env.server.fetch(r);
};
const ledger = new PayerLedger({ payer_id: "pay_a", period: "2026-12", caps: { payer: 100_000_000n,
  members: { usr_a: 60_000_000n }, books: { book_north: 100_000_000n } }, policy_version: "fixture" });
const inferenceBefore = JSON.stringify(ledger.snapshot());

console.log("record");
const rec = Q.qualification("reference_client", "desktop");
check("client, transport, OAuth profile, model location and version recorded", rec.state === "mock_verified" && /outbound HTTPS/.test(rec.transport)
  && /no manual bearer/.test(rec.oauth) && rec.client_revision === "2" && rec.model_location === "none (protocol only)", rec);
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
check("HTTPS requests stay on the approved Worker with redirects and ambient credentials disabled", fetches.every(([url, redirect, credentials]) =>
  url === "https://mcp.invalid/mcp" && redirect === "error" && credentials === "omit"), fetches);
check("listing, snapshot, flows and comparison consumed exactly six data units", env.dataQuota.used.get(g.grant_id) === 6, env.dataQuota.used.get(g.grant_id));
const b = McpTestClient.boundary();
check("boundary shown: outbound only, user's model, no attestation of client behaviour, offline export path", /no inbound port/i.test(b.connection)
  && /runs on your device/.test(b.model) && /cannot see or attest/.test(b.attestation) && /offline packet/.test(b.offline), b);

console.log("failure paths");
const g2 = env.grant({ host: local, scopes: ["portfolio:read"] });
const c2 = new McpTestClient({ endpoint: "https://mcp.invalid/mcp", fetch: fx, tokenProvider: async () => g2.token_for_oauth_layer });
await c2.connect();
check("missing capability: compare tool not granted → capability_missing", (await c2.call("compare_risk_models", { book: "book_north", scenario_a: "base", scenario_b: "ethx_-15" })).outcome === "capability_missing", null);
const beforeUnknown = fetches.length;
check("an unrecognized operation never makes a request", (await c2.call("generate_analysis")).outcome === "capability_missing" && fetches.length === beforeUnknown, null);
check("denied book → denied, with the masked code an external client gets", (await c2.call("get_portfolio_snapshot", { book: "book_south" })).code === "not_available", null);
let renewals = 0;
const c3 = new McpTestClient({ endpoint: "https://mcp.invalid/mcp", fetch: fx, tokenProvider: async ({ renew }) => { if (renew) { renewals++; throw new Error("auth server down"); } return "mcp_not_a_real_token"; } });
check("failed renewal → renewal_failed after one attempt, no manual token prompt", (await c3.connect()).outcome === "renewal_failed" && renewals === 1, null);
const c4 = new McpTestClient({ endpoint: "https://mcp.invalid/mcp", fetch: async () => { throw new TypeError("network down"); }, tokenProvider: async () => g2.token_for_oauth_layer });
check("network loss → network_unavailable, no fallback host", (await c4.connect()).outcome === "network_unavailable", null);
const c5 = new McpTestClient({ endpoint: "https://mcp.invalid/mcp", fetch: fx, tokenProvider: async () => g2.token_for_oauth_layer, protocolVersion: "2099-01-01" });
check("unsupported protocol version → refused, not silently downgraded", (await c5.connect()).outcome === "unsupported_protocol_version", null);
check("strict tenant: the desktop agent cannot be granted (external disclosure denied)", env.grant({ host: local, tenant: "ten_strict" }).code === "strict_tenant_blocks_external_host", null);
env.tenants.get("ten_fixture_a").strict = true;
check("an existing desktop grant stops reading when the tenant switches to strict mode", (await c2.call("get_portfolio_snapshot", { book: "book_north" })).outcome === "denied", null);
env.tenants.get("ten_fixture_a").strict = false;

console.log("native OAuth adapter and reference workflow");
const discovery = await discoverDesktopResource({ endpoint: "https://mcp.invalid/mcp", authorizationServer: "https://auth.invalid", scopes: ["portfolio:read"], fetch: fx });
const asked = [];
const lifecycle = [];
const integrated = await openDesktopSession({ discovery,
  fetch: async (request) => { lifecycle.push((await request.clone().json()).method); return fx(request); },
  acquireToken: async (context) => { asked.push(context); return context.renew ? g2.token_for_oauth_layer : "mcp_expired_fixture_grant"; },
});
check("desktop OAuth receives the discovered audience, configured authority and exact scope, with one successful renewal",
  integrated.ok && asked.length === 2 && asked[0].renew === false && asked[1].renew === true && asked.every((ask) =>
    ask.resource === "https://mcp.invalid/mcp" && ask.authorizationServer === "https://auth.invalid/" && ask.scopes.join() === "portfolio:read"), asked);
check("MCP lifecycle sends initialized before listing negotiated tools", lifecycle.join() === "initialize,initialize,notifications/initialized,tools/list", lifecycle);
const unavailableScope = await discoverDesktopResource({ endpoint: "https://mcp.invalid/mcp", authorizationServer: "https://auth.invalid", scopes: ["undocumented:read"], fetch: fx });
check("an unsupported advertised scope stops before token acquisition", unavailableScope.outcome === "resource_discovery_failed", unavailableScope);
check("serialized client state contains no OAuth credential", !JSON.stringify(integrated.client).includes(g2.token_for_oauth_layer), null);

const desktop = desktopAgent();
const preview = await desktop.begin();
await desktop.approve();
const checked = await desktop.read();
check("desktop workflow is pinned to North and matches the snapshot, flow and stress evidence", preview.ok && preview.preview.revision === "pr-north-2"
  && checked.ok && checked.list.items.map((item) => item.alias).join() === "North" && checked.snapshot.subtotal_usd === "18000.00" && checked.flows.items.length === 5
  && checked.models.differences.some((m) => m.a === "1.2500" && m.b === "1.0625") && desktop.inspect().data_units === 6, checked.ok);
desktop.setOnline(false);
check("network loss stops before any portfolio value or fallback, with no data unit charged", (await desktop.read()).outcome === "network_unavailable"
  && desktop.inspect().data_units === 6, desktop.inspect());
const file = desktop.exportFile();
const offline = readPacket(JSON.stringify(file.packet), { now: Date.parse(file.packet.exported_at) });
check("offline file is available independently while disconnected and repeats the pinned subtotal", file.ok && file.inference_usage === 0
  && offline.state === "checksum_ok" && offline.recomputed.subtotal_usd === "18000.00" && offline.revision === "pr-north-2"
  && file.warning.includes("cannot be recalled") && desktop.inspect().data_units === 6, null);
desktop.revoke();
desktop.setOnline(true);
check("the first post-revocation read is denied with a zero-field history entry", (await desktop.read()).outcome === "revoked"
  && desktop.history()[0].fields === 0, desktop.history()[0]);
const strict = desktopAgent({ scenario: "strict" });
const restricted = desktopAgent({ scenario: "strict_no_export" });
check("strict mode blocks external consent while applying the independent file policy", !(await strict.begin()).ok && strict.exportFile().ok
  && !(await restricted.begin()).ok && restricted.exportFile().code === "export_denied_by_policy", null);
check("reference client and Worker reads leave the inference ledger untouched", JSON.stringify(ledger.snapshot()) === inferenceBefore && ledger.journal.length === 0, null);

console.log("\nUNRUN: LM Studio, real OAuth credentials, operating-system clients and local model execution.");
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
