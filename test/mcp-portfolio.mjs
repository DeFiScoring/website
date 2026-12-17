// #867 portfolio, model, flow, claim and receipt reads over MCP. Synthetic only; no host is contacted.
import { createMcpServer } from "../worker/mcp/server.js";
import { PORTFOLIO_TOOLS } from "../worker/mcp/portfolio-tools.js";
import * as G from "../worker/lib/mcp-grants.js";
import { PayerLedger } from "../worker/lib/usage-ledger.js";
import { loadResolver, memoryStore } from "./fixtures/connectors/resolver.mjs";
import { buildPortfolioStore, T0 } from "./fixtures/portfolio/book.mjs";

let pass = 0, fail = 0;
const check = (n, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "  ✓" : "  ✗"} ${n}${ok ? "" : "  → " + JSON.stringify(d)}`); };
const H = 3600_000, DAY = 24 * H;
let clock = T0;
let seq = 0;
const random = (n) => (++seq).toString(16).padStart(n * 2, "0").slice(-n * 2);

const R = await loadResolver();
console.log(`ratings resolver: ${R.IMPL}`);
const store = memoryStore();
const pstore = buildPortfolioStore();
const dataQuota = (() => { const used = new Map(); let limit = 1000; return { used, setLimit: (l) => (limit = l),
  consume({ grant_id, units }) { const n = used.get(grant_id) || 0; if (n + units > limit) return { ok: false, retry_after_s: 3600 }; used.set(grant_id, n + units); return { ok: true }; } }; })();
// Inference-side tripwires: a ledger the server is never given, and an AI
// binding it must refuse outright (the server throws if one is passed).
const ledger = new PayerLedger({ payer_id: "pay_a", period: "2026-12", caps: { payer: 100_000_000n, members: { usr_a: 60_000_000n }, books: { book_north: 100_000_000n } }, policy_version: "pol-1" });
let aiTouches = 0;
const AI = new Proxy({}, { get() { aiTouches++; throw new Error("AI binding touched"); } });
// The ledger's whole mutable state: jobs and the append-only journal.
const ledgerState = () => JSON.stringify({ jobs: [...ledger.jobs.entries()], journal: ledger.journal }, (k, v) => typeof v === 'bigint' ? v.toString() : v);
const before = ledgerState();

const gs = G.emptyGrantStore();
const tenants = new Map([["ten_fixture_a", { id: "ten_fixture_a", strict: false }], ["ten_fixture_b", { id: "ten_fixture_b", strict: false }]]);
const deps = { resource: "https://mcp.invalid/mcp", authorizationServers: ["https://auth.invalid"], allowedOrigins: [],
  ratings: R, store, reports: new Map(), grants: gs, tenants, quota: { async take() { return { ok: true }; } }, now: () => clock, portfolio: { pstore, dataQuota } };
const aiRefused = (() => { try { createMcpServer({ ...deps, AI }); return false; } catch (e) { return /refuses a AI dependency/.test(e.message); } })();
const server = createMcpServer(deps);
const rpc = async (token, method, params) => {
  const res = await server.fetch(new Request("https://mcp.invalid/mcp", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++seq, method, params }) }));
  return { status: res.status, body: await res.json() };
};
const call = async (token, name, args = {}) => (await rpc(token, "tools/call", { name, arguments: args })).body.result;
const claude = { id: "host_claude", name: "Claude", external: true };
const ALL = ["portfolio:read", "models:compare", "flows:read", "claims:read", "receipts:read"];
const grant = (o = {}) => {
  const p = G.proposeGrant(gs, { tenant: tenants.get("ten_fixture_a"), user: "usr_a", host: claude, books: ["book_north", "book_south", "book_stale"], scopes: ALL,
    expires_at: clock + 30 * DAY, now: clock, random, ownedBooks: ["book_north", "book_south", "book_stale"], purpose: "portfolio_review", ...o });
  if (!p.ok) return p;
  return { ...G.confirmGrant(gs, p.proposal_id, { user: o.user ?? "usr_a", now: clock, random }), preview: p.preview };
};

console.log("tool contract");
check("a server offered a Workers AI binding refuses to start (no paid inference path exists)", aiRefused && aiTouches === 0, aiTouches);
for (const t of PORTFOLIO_TOOLS) {
  check(`${t.name}: schema, scope, data budget and result fields declared; read-only`, t.inputSchema.additionalProperties === false && G.TOOL_SCOPE[t.name] === t._meta.scope && t._meta.data_budget.units > 0
    && ["status", "coverage", "cutoff", "revision", "provenance"].every((k) => t._meta.result.includes(k)) && t.annotations.readOnlyHint && !t.annotations.destructiveHint, t._meta);
}
check("no hosted-analysis, purchase, approval or order tool exists", !PORTFOLIO_TOOLS.some((t) => /run|analy[sz]e_|buy|purchase|pay|approve|order|subscribe|top_?up/.test(t.name) && t.name !== "get_analysis_receipt"), PORTFOLIO_TOOLS.map((t) => t.name));
check("portfolio scopes need the portfolio purpose and a named book", G.proposeGrant(gs, { tenant: tenants.get("ten_fixture_a"), user: "usr_a", host: claude, scopes: ["portfolio:read"], expires_at: clock + DAY, now: clock, random, ownedBooks: [] }).code === "purpose_requires_book", null);

const g1 = grant();
const tok = g1.token_for_oauth_layer;
check("preview names purpose, revision, recipient and zero hosted inference", g1.preview.purpose === "portfolio_review" && g1.preview.revision === "latest" && g1.preview.recipient === "host_claude" && g1.preview.hosted_inference_tokens === 0, g1.preview);
const ratingsOnly = G.confirmGrant(gs, G.proposeGrant(gs, { tenant: tenants.get("ten_fixture_a"), user: "usr_a", host: claude, scopes: ["rating:read"], expires_at: clock + DAY, now: clock, random, ownedBooks: [] }).proposal_id, { user: "usr_a", now: clock, random }).token_for_oauth_layer;
check("a ratings-only grant lists none of the portfolio tools", (await rpc(ratingsOnly, "tools/list", {})).body.result.tools.every((t) => !t.name.includes("portfolio")), null);
check("a portfolio grant lists exactly the six tools", (await rpc(tok, "tools/list", {})).body.result.tools.map((t) => t.name).sort().join() === PORTFOLIO_TOOLS.map((t) => t.name).sort().join(), null);

console.log("reads on previously computed results");
const snap = await call(tok, "get_portfolio_snapshot", { book: "book_north" });
const s = snap.structuredContent;
check("snapshot: subtotal 18000.00, unsupported H-04, breached scope B HF 0.8000 deficit 500.00, P&L 150.00", s.subtotal_usd === "18000.00" && s.unsupported.join() === "H-04"
  && s.loans.scopes.some((x) => x.state === "breached" && x.health_factor === "0.8000" && x.deficit_usd === "500.00") && s.flow.pnl_usd === "150.00", s);
check("snapshot carries status, coverage, cutoff, revision, provenance and data budget", s.status === "ok" && s.coverage.state === "incomplete" && s.cutoff && s.revision === "pr-north-2" && s.provenance.length === 2 && s.data_budget.units === 2, null);
check("no cross-scope health factor is produced", s.loans.cross_scope_health_factor === "suppressed" && !JSON.stringify(s).includes("1.1"), null);
const raw = JSON.stringify(snap);
check("no client note, client name or wallet address leaves", !/advisor note|Fixture Client|0x1111|0x2222/.test(raw), null);
const allowed = new Set(G.OUTGOING_FIELDS.get_portfolio_snapshot.map((f) => f.split(/[.[ ]/)[0]));
check("snapshot keys stay inside the declared outgoing fields", Object.keys(s).every((k) => allowed.has(k) || ["coverage", "cutoff", "revision", "provenance", "data_budget"].includes(k)), Object.keys(s));
const cmp = (await call(tok, "compare_risk_models", { book: "book_north", scenario_a: "base", scenario_b: "ethx_-15" })).structuredContent;
check("compare two computed scenarios: scope A 1.2500 → 1.0625, scope B 0.8000 → 0.6800", cmp.incompatibilities.length === 0 && cmp.differences.some((d) => d.a === "1.2500" && d.b === "1.0625") && cmp.differences.some((d) => d.a === "0.8000" && d.b === "0.6800"), cmp.differences);
const inc = (await call(tok, "compare_risk_models", { book: "book_north", scenario_a: "base", scenario_b: "old_method" })).structuredContent;
check("incompatible scenarios are stated, not compared", inc.differences.length === 0 && inc.incompatibilities.includes("method version differs") && inc.incompatibilities.includes("revision differs"), inc.incompatibilities);
const missing = await call(tok, "compare_risk_models", { book: "book_north", scenario_a: "base", scenario_b: "eth_-50" });
check("an uncomputed scenario is refused, never computed on demand", missing.isError && missing.structuredContent.error.code === "scenario_not_computed", missing);
const claims = (await call(tok, "compare_source_claims", { book: "book_north" })).structuredContent;
check("source disagreement shown with both values, never averaged", claims.claims.find((c) => c.claim_id === "cl-2").disagreement && claims.claims.find((c) => c.claim_id === "cl-2").sources.map((x) => x.value).join() === "2500.00,2440.00" && !raw.includes("2470"), claims.claims);

console.log("pagination and retries");
const p1 = (await call(tok, "get_trade_flows", { book: "book_north", limit: "3" })).structuredContent;
const p2 = (await call(tok, "get_trade_flows", { book: "book_north", limit: "3", cursor: p1.next_cursor })).structuredContent;
const p3 = (await call(tok, "get_trade_flows", { book: "book_north", limit: "3", cursor: p2.next_cursor })).structuredContent;
check("three pages cover seven flows once, last page has no cursor", [...p1.items, ...p2.items, ...p3.items].map((f) => f.id).join() === "F-1,F-2,F-3,F-4,F-5,F-6,F-7" && p3.next_cursor === null, null);
const retry = (await call(tok, "get_trade_flows", { book: "book_north", limit: "3", cursor: p1.next_cursor })).structuredContent;
check("retrying a page returns the same page", JSON.stringify(retry.items) === JSON.stringify(p2.items), null);
const lp = (await call(tok, "list_portfolios", { limit: "1" })).structuredContent;
check("list_portfolios omits restricted clients and pages by alias", lp.items[0].alias === "North" && lp.next_cursor !== null, lp);
const rcpt = (await call(tok, "get_analysis_receipt", { run_id: "run_fixture_1" })).structuredContent;
check("receipt visible to the payer owner, without analysis text", rcpt.total === "0.0029025" && !JSON.stringify(rcpt).includes("analysis text"), rcpt);
check("every pure read moved the data quota and nothing else", dataQuota.used.get(g1.grant_id) > 0, dataQuota.used);
check("zero inference-ledger movement across all reads, pages and retries", ledgerState() === before && ledger.journal.length === 0, null);
check("the AI binding was never touched", aiTouches === 0, aiTouches);

console.log("policy on every call");
const flowCursor = p1.next_cursor;
const viewer = grant({ user: "usr_viewer", books: ["book_north"], ownedBooks: ["book_north"] });
// (usr_viewer does not hold the book in the portfolio store)
check("a user who does not hold the book gets access_withdrawn", (await call(viewer.token_for_oauth_layer, "get_portfolio_snapshot", { book: "book_north" })).structuredContent.error.code === "access_withdrawn", null);
pstore.books.get("book_north").holders.add("usr_viewer");
pstore.payerRoles.get("pay_a").set("usr_viewer", "viewer");
check("a non-payer cannot read the usage receipt", (await call(viewer.token_for_oauth_layer, "get_analysis_receipt", { run_id: "run_fixture_1" })).structuredContent.error.code === "not_payer", null);
check("another grant cannot use this grant's cursor", (await call(viewer.token_for_oauth_layer, "get_trade_flows", { book: "book_north", cursor: flowCursor })).structuredContent.error.code === "invalid_cursor", null);
check("restricted client: refused", (await call(tok, "get_portfolio_snapshot", { book: "book_south" })).structuredContent.error.code === "restricted_client", null);
const outside = (await call(tok, "get_portfolio_snapshot", { book: "book_east" })).structuredContent.error;
const nowhere = (await call(tok, "get_portfolio_snapshot", { book: "book_nowhere" })).structuredContent.error;
check("a book outside the grant and a nonexistent book answer the same: not_available", outside.code === "not_available" && JSON.stringify(outside) === JSON.stringify(nowhere), { outside, nowhere });
pstore.books.get("book_north").holders.delete("usr_a");
check("access removed after grant time → refused on the next call", (await call(tok, "get_portfolio_snapshot", { book: "book_north" })).structuredContent.error.code === "access_withdrawn", null);
check("…and its old cursor recovers nothing", (await call(tok, "get_trade_flows", { book: "book_north", cursor: flowCursor })).structuredContent.error.code === "access_withdrawn", null);
pstore.books.get("book_north").holders.add("usr_a");
pstore.books.get("book_north").client_restricted = true;
check("client restricted after grant time → refused", (await call(tok, "compare_source_claims", { book: "book_north" })).structuredContent.error.code === "restricted_client", null);
pstore.books.get("book_north").client_restricted = false;
G.revokeGrant(gs, g1.grant_id, { user: "usr_a", now: clock });
check("withdrawn grant: 401 before any data", (await rpc(tok, "tools/call", { name: "get_trade_flows", arguments: { book: "book_north", cursor: flowCursor } })).status === 401, null);
const g2 = grant({ expires_at: clock + H });
clock += 2 * H;
check("expired grant: 401", (await rpc(g2.token_for_oauth_layer, "tools/call", { name: "get_portfolio_snapshot", arguments: { book: "book_north" } })).status === 401, null);
const pinned = grant({ revision: "pr-north-1" });
const ps = (await call(pinned.token_for_oauth_layer, "get_portfolio_snapshot", { book: "book_north" })).structuredContent;
check("a revision-pinned grant reads its revision and is told it is superseded", ps.revision === "pr-north-1" && ps.correction.status === "superseded" && ps.correction.superseded_by === "pr-north-2", ps.correction);

console.log("typed results instead of paid fallbacks");
const g3 = grant();
const st = (await call(g3.token_for_oauth_layer, "get_portfolio_snapshot", { book: "book_stale" })).structuredContent;
check("stale evidence → status stale_evidence, values withheld, no run started", st.status === "stale_evidence" && !("holdings" in st) && /No run was started/.test(st.next_step), st);
dataQuota.setLimit(0);
const dq = await call(g3.token_for_oauth_layer, "get_portfolio_snapshot", { book: "book_north" });
check("depleted data quota → data_quota_exhausted, nothing purchased or queued", dq.structuredContent.status === "data_quota_exhausted" && /Nothing was purchased/.test(dq.structuredContent.next_step) && !("holdings" in dq.structuredContent), dq.structuredContent);
check("still zero inference-ledger movement and no AI access", ledgerState() === before && aiTouches === 0, null);
const logText = JSON.stringify(gs.log);
check("audit log carries opaque refs only (no book id, note or address)", !/book_north|advisor|0x1111|0x2222/.test(logText) && gs.log.some((e) => e.tool === "get_portfolio_snapshot"), null);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
