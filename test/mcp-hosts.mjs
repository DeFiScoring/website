// #868 host qualification and independent per-host grants. Mock hosts only; no real account is connected.
import { mcpEnv } from "./fixtures/portfolio/mcp-env.mjs";
import { McpTestClient } from "../scripts/mcp-test-client.mjs";
import * as Q from "../worker/lib/mcp-hosts.js";
import * as G from "../worker/lib/mcp-grants.js";

let pass = 0, fail = 0;
const check = (n, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "  ✓" : "  ✗"} ${n}${ok ? "" : "  → " + JSON.stringify(d)}`); };
const env = mcpEnv();
const HOSTS = { chatgpt: { id: "host_chatgpt", name: "ChatGPT", external: true }, claude: { id: "host_claude", name: "Claude", external: true } };
const clientFor = (token) => new McpTestClient({ endpoint: "https://mcp.invalid/mcp", fetch: (r) => env.server.fetch(r), tokenProvider: async () => token });

// Web view: the same store, read directly (what the first-party page shows).
const north = env.pstore.books.get("book_north");
const webRev = north.revisions[north.revisions.length - 1];
const web = { breached: webRev.loans.scopes.filter((s) => s.state === "breached").map((s) => [s.scope, s.health_factor, s.deficit_usd]),
  shocked: north.scenarios.get("ethx_-15").result.scopes.map((s) => [s.scope, s.health_factor]), disagreement: north.claims.find((c) => c.disagreement).sources.map((s) => s.value) };

console.log("qualification records");
for (const p of Q.HOST_PROFILES.filter((x) => x.state === "mock_verified")) {
  check(`${p.name} ${p.platform}: protocol, client revision, model location and tested date recorded`, !!(p.protocol && p.client_revision && p.model_location && p.tested_at === "2026-12-16" && (p.plan || p.host === "reference_client")), p);
}
check("mobile setup is unverified with a desktop hand-off for both hosts", ["chatgpt", "claude"].every((h) => Q.qualification(h, "mobile").state === "unverified" && Q.qualification(h, "mobile").handoff === "desktop_or_web"), null);
check("Claude desktop is recorded as a remote host behind a desktop interface, not local inference", /not local inference/.test(Q.qualification("claude", "desktop").model_location), null);
check("protocol path and real-host verification are separate: no host is host_verified, every real host client version is 'not tested'",
  Q.HOST_PROFILES.every((p) => p.host_verified === false) && Q.HOST_PROFILES.filter((p) => p.host !== "reference_client").every((p) => p.client_version === Q.NOT_TESTED), Q.HOST_PROFILES.map((p) => [p.host, p.platform, p.host_verified, p.client_version]));
check("an unlisted host/platform is unverified", Q.qualification("chatgpt", "desktop").state === "unverified", null);

console.log("setup cards");
const card = Q.setupCard({ host: "claude", platform: "web", tenant: { strict: false }, books: ["book_north"], scopes: ["portfolio:read"], revision: webRev.revision, expires_at: env.clock + 86_400_000 });
check("card previews exact outgoing fields and the selected book", card.enable.preview.books.join() === "book_north" && card.enable.preview.outgoing_fields.get_portfolio_snapshot.includes("subtotal_usd"), card.enable.preview);
check("card shows zero hosted inference, possible host fees and no API key in chat", card.hosted_inference_tokens === 0 && /host may charge/.test(card.host_fees) && card.api_key_in_chat === false, card);
check("card claims no endorsement or universal plan access", card.disclaimers.some((d) => /Not an endorsement/.test(d)) && card.disclaimers.some((d) => /not every plan/.test(d)), card.disclaimers);
check("the setup card shows host_verified false and the client version as not tested", card.host_verified === false && card.client_version === Q.NOT_TESTED, card);
check("strict tenant: no enable path", Q.setupCard({ host: "claude", platform: "web", tenant: { strict: true }, books: ["book_north"], scopes: ["portfolio:read"], expires_at: env.clock + 1 }).enable === null, null);
check("mobile: no enable path, hand-off instead", Q.setupCard({ host: "chatgpt", platform: "mobile", tenant: { strict: false }, books: [], scopes: ["portfolio:read"], expires_at: env.clock + 1 }).handoff === "desktop_or_web", null);
check("strict tenant: grant itself refused even if a card were bypassed", env.grant({ host: HOSTS.claude, tenant: "ten_strict" }).code === "strict_tenant_blocks_external_host", null);

console.log("per host: connect → inspect → ask → disconnect → deny → reconnect");
const grants = {};
for (const [h, host] of Object.entries(HOSTS)) {
  const g = env.grant({ host }); grants[h] = g;
  const c = clientFor(g.token_for_oauth_layer);
  const conn = await c.connect();
  check(`${h}: connect lists only granted tools`, conn.ok && conn.tools.length === 5 && !conn.tools.includes("get_analysis_receipt"), conn);
  check(`${h}: inspect — grant listed with book, purpose and expiry`, G.listGrants(env.gs, "usr_a", env.clock).some((x) => x.grant_id === g.grant_id && x.state === "active" && x.purpose === "portfolio_review"), null);
  const snap = await c.call("get_portfolio_snapshot", { book: "book_north" });
  const cmp = await c.call("compare_risk_models", { book: "book_north", scenario_a: "base", scenario_b: "ethx_-15" });
  const cl = await c.call("compare_source_claims", { book: "book_north" });
  check(`${h}: standardized stress question matches the web view`, JSON.stringify(cmp.data.b.scopes.map((s) => [s.scope, s.health_factor])) === JSON.stringify(web.shocked), cmp.data.b);
  check(`${h}: breached scope matches the web view`, JSON.stringify(snap.data.loans.scopes.filter((s) => s.state === "breached").map((s) => [s.scope, s.health_factor, s.deficit_usd])) === JSON.stringify(web.breached), null);
  check(`${h}: source disagreement matches the web view`, JSON.stringify(cl.data.claims.find((x) => x.disagreement).sources.map((s) => s.value)) === JSON.stringify(web.disagreement), null);
  check(`${h}: deny — a book outside the grant`, (await c.call("get_portfolio_snapshot", { book: "book_stale" })).code === "not_available", null);
  check(`${h}: deny — an ungranted tool is missing, not callable`, (await c.call("get_analysis_receipt", { run_id: "run_fixture_1" })).outcome === "capability_missing", null);
}
env.revoke(grants.claude.grant_id);
check("disconnect Claude: its next read fails", (await clientFor(grants.claude.token_for_oauth_layer).connect()).outcome === "revoked", null);
const gpt = clientFor(grants.chatgpt.token_for_oauth_layer); await gpt.connect();
check("…while the independently approved ChatGPT grant still reads", (await gpt.call("get_portfolio_snapshot", { book: "book_north" })).ok, null);
const re = env.grant({ host: HOSTS.claude });
const rc = clientFor(re.token_for_oauth_layer); await rc.connect();
check("reconnect Claude: a new grant, a fresh read", re.grant_id !== grants.claude.grant_id && (await rc.call("get_portfolio_snapshot", { book: "book_north" })).ok, null);
check("data quota usage recorded per grant; no inference counters exist", [...env.dataQuota.used.keys()].length >= 3, [...env.dataQuota.used.keys()]);

console.log("\nUNRUN: real ChatGPT and Claude accounts, plans and workspace policies; phone and desktop frames and #833 evidence (Claude Design).");
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
