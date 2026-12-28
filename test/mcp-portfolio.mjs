// #867 portfolio, model, flow, claim and receipt reads over MCP. Synthetic only; no host is contacted.
import { createMcpServer } from "../worker/mcp/server.js";
import { PORTFOLIO_TOOLS } from "../worker/mcp/portfolio-tools.js";
import * as G from "../worker/lib/mcp-grants.js";
import { PayerLedger } from "../worker/lib/usage-ledger.js";
import { buildStore, quotaCounter } from "./fixtures/distribution/store.mjs";
import { buildPortfolioStore, T0 } from "./fixtures/portfolio/book.mjs";

let pass = 0, fail = 0;
const check = (n, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "  ✓" : "  ✗"} ${n}${ok ? "" : "  → " + JSON.stringify(d)}`); };
const H = 3600_000, DAY = 24 * H;
let clock = T0;
let seq = 0;
const random = (n) => (++seq).toString(16).padStart(n * 2, "0").slice(-n * 2);

const { store } = buildStore();
// The source stays confirmed as this suite moves its clock; outages are tested in channel-policy.mjs.
Object.defineProperty(store.publication, "checked_at", { get: () => clock });
const pstore = buildPortfolioStore();
const dataQuota = (() => { const used = new Map(), spent = new Map(); let limit = 1000; return { used, spent, setLimit: (l) => (limit = l),
  consume({ grant_id, quota_id, units }) { const n = spent.get(quota_id) || 0; if (n + units > limit) return { ok: false, retry_after_s: 3600 }; spent.set(quota_id, n + units); used.set(grant_id, (used.get(grant_id) || 0) + units); return { ok: true }; } }; })();
// Inference-side tripwires: a ledger and an AI binding that the server is never given.
const ledger = new PayerLedger({ payer_id: "pay_a", period: "2026-12", caps: { payer: 100_000_000n, members: { usr_a: 60_000_000n }, books: { book_north: 100_000_000n } }, policy_version: "pol-1" });
let aiTouches = 0;
const AI = new Proxy({}, { get() { aiTouches++; throw new Error("AI binding touched"); } });
const before = JSON.stringify(ledger.snapshot());

const gs = G.emptyGrantStore();
const tenants = new Map([["ten_fixture_a", { id: "ten_fixture_a", strict: false }], ["ten_fixture_b", { id: "ten_fixture_b", strict: false }]]);
const opts = { resource: "https://mcp.invalid/mcp", authorizationServers: ["https://auth.invalid"], allowedOrigins: [],
  store, grants: gs, tenants, quota: quotaCounter({ limit: 1000 }), now: () => clock, mayRead: ({ tenant, user, book }) => (book === null ? pstore.accountKinds.get(tenant)?.has(user) === true : pstore.books.get(book)?.holders.has(user) === true), portfolio: { pstore, dataQuota } };
let aiRefused = false;
try { createMcpServer({ ...opts, AI }); } catch (e) { aiRefused = /refuses a AI dependency/.test(e.message); }
const server = createMcpServer(opts);
const rpc = async (token, method, params) => {
  const res = await server.fetch(new Request("https://mcp.invalid/mcp", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++seq, method, params }) }));
  return { status: res.status, body: await res.json() };
};
const call = async (token, name, args = {}) => (await rpc(token, "tools/call", { name, arguments: args })).body.result;
const claude = { id: "host_claude", name: "Claude", external: true };
const ALL = ["portfolio:read", "models:compare", "flows:read", "claims:read", "receipts:read"];
const grant = (o = {}) => {
  const books = o.books ?? ["book_north", "book_south", "book_stale"];
  const book_revisions = o.revision === undefined ? Object.fromEntries(books.map((id) => [id, pstore.books.get(id).revisions.at(-1).revision])) : undefined;
  const p = G.proposeGrant(gs, { tenant: tenants.get("ten_fixture_a"), user: "usr_a", host: claude, books, scopes: ALL, book_revisions,
    expires_at: clock + 30 * DAY, now: clock, random, ownedBooks: ["book_north", "book_south", "book_stale"], purpose: "portfolio_review", ...o });
  if (!p.ok) return p;
  return { ...G.confirmGrant(gs, p.proposal_id, { user: o.user ?? "usr_a", now: clock, random }), preview: p.preview };
};

console.log("tool contract");
for (const t of PORTFOLIO_TOOLS) {
  check(`${t.name}: schema, scope, data budget and result fields declared; read-only`, t.inputSchema.additionalProperties === false && G.TOOL_SCOPE[t.name] === t._meta.scope && t._meta.data_budget.units > 0
    && ["status", "coverage", "cutoff", "revision", "provenance"].every((k) => t._meta.result.includes(k))
    && t._meta.result_statuses.includes("data_quota_exhausted") && t.annotations.readOnlyHint && !t.annotations.destructiveHint, t._meta);
}
check("no hosted-analysis, purchase, approval or order tool exists", !PORTFOLIO_TOOLS.some((t) => /run|analy[sz]e_|buy|purchase|pay|approve|order|subscribe|top_?up/.test(t.name) && t.name !== "get_analysis_receipt"), PORTFOLIO_TOOLS.map((t) => t.name));
check("portfolio scopes need the portfolio purpose and a named book", G.proposeGrant(gs, { tenant: tenants.get("ten_fixture_a"), user: "usr_a", host: claude, scopes: ["portfolio:read"], expires_at: clock + DAY, now: clock, random, ownedBooks: [] }).code === "purpose_requires_book", null);

const g1 = grant();
const tok = g1.token_for_oauth_layer;
check("preview names purpose, each pinned revision, recipient and zero hosted inference", g1.preview.purpose === "portfolio_review"
  && g1.preview.book_revisions.book_north === "pr-north-2" && g1.preview.book_revisions.book_south === "pr-south-1"
  && g1.preview.recipient === "host_claude" && g1.preview.hosted_inference_tokens === 0, g1.preview);
check("a portfolio grant requires a concrete pin for each selected book", grant({ revision: "latest" }).code === "revision_required"
  && grant({ book_revisions: { book_north: "pr-north-2" } }).code === "revision_required", null);
const ratingsOnly = G.confirmGrant(gs, G.proposeGrant(gs, { tenant: tenants.get("ten_fixture_a"), user: "usr_a", host: claude, scopes: ["rating:read"], expires_at: clock + DAY, now: clock, random, ownedBooks: [] }).proposal_id, { user: "usr_a", now: clock, random }).token_for_oauth_layer;
check("a ratings-only grant lists none of the portfolio tools", (await rpc(ratingsOnly, "tools/list", {})).body.result.tools.map((t) => t.name).join() === "get_rating", null);
check("a portfolio grant lists exactly the six tools", (await rpc(tok, "tools/list", {})).body.result.tools.map((t) => t.name).sort().join() === PORTFOLIO_TOOLS.map((t) => t.name).sort().join(), null);
const snapshotsOnly = grant({ books: ["book_north"], revision: "pr-north-2", scopes: ["portfolio:read"] });
const limitedToken = snapshotsOnly.token_for_oauth_layer;
check("a scoped consent lists only the corresponding tools and refuses flows", (await rpc(limitedToken, "tools/list", {})).body.result.tools.map((t) => t.name).join() === "list_portfolios,get_portfolio_snapshot"
  && (await rpc(limitedToken, "tools/call", { name: "get_trade_flows", arguments: { book: "book_north" } })).status === 403, null);

console.log("reads on previously computed results");
const north = pstore.books.get("book_north");
const current = north.revisions.at(-1);
const privateNote = "nested advisor note";
north.alias = "Fixture Client";
current.coverage.notes = { note: privateNote };
current.method.notes = privateNote;
current.flow.notes = privateNote;
current.provenance[0].notes = privateNote;
current.scenarios.get("ethx_-15").method.notes = privateNote;
const snap = await call(tok, "get_portfolio_snapshot", { book: "book_north" });
const s = snap.structuredContent;
check("snapshot: subtotal 18000.00, unsupported H-04, breached scope B HF 0.8000 deficit 500.00, P&L 150.00", s.subtotal_usd === "18000.00" && s.unsupported.join() === "H-04"
  && s.loans.scopes.some((x) => x.state === "breached" && x.health_factor === "0.8000" && x.deficit_usd === "500.00") && s.flow.pnl_usd === "150.00", s);
check("snapshot carries status, coverage, cutoff, revision, provenance and data budget", s.status === "ok" && s.coverage.state === "incomplete" && s.cutoff && s.revision === "pr-north-2" && s.provenance.length === 2 && s.data_budget.units === 2, null);
check("no cross-scope health factor is produced", s.loans.cross_scope_health_factor === "suppressed" && !JSON.stringify(s).includes("1.1"), null);
const raw = JSON.stringify(snap);
check("no client note, client name or wallet address leaves", !/advisor note|Fixture Client|0x0000/.test(raw), null);
const allowed = new Set(G.OUTGOING_FIELDS.get_portfolio_snapshot.map((f) => f.split(/[.[ ]/)[0]));
check("snapshot keys stay inside the declared outgoing fields", Object.keys(s).every((k) => allowed.has(k) || ["coverage", "cutoff", "revision", "provenance", "data_budget"].includes(k)), Object.keys(s));
const cmp = (await call(tok, "compare_risk_models", { book: "book_north", scenario_a: "base", scenario_b: "ethx_-15" })).structuredContent;
check("compare two computed scenarios: scope A 1.2500 → 1.0625, scope B 0.8000 → 0.6800", cmp.incompatibilities.length === 0 && cmp.differences.some((d) => d.a === "1.2500" && d.b === "1.0625") && cmp.differences.some((d) => d.a === "0.8000" && d.b === "0.6800"), cmp.differences);
check("scenario projection keeps the approved shock and drops nested notes", cmp.b.shock.ETHX === "-0.15" && !JSON.stringify(cmp).includes(privateNote), cmp.b);
const wrongBasis = { ...current.scenarios.get("base"), cutoff: current.cutoff.replace("10:00", "09:00"),
  basis: { ...current.model_basis, price_basis: "other_price_basis" }, method: { id: "loan-health", version: "0" } };
current.scenarios.set("different_basis", wrongBasis);
const inc = (await call(tok, "compare_risk_models", { book: "book_north", scenario_a: "base", scenario_b: "different_basis" })).structuredContent;
check("incompatible scenarios return reasons and omit both sides' values", inc.a === null && inc.b === null && inc.differences.length === 0
  && ["method version differs", "cutoff differs", "price_basis differs"].every((reason) => inc.incompatibilities.includes(reason)), inc);
const otherRevision = await call(tok, "compare_risk_models", { book: "book_north", scenario_a: "base", scenario_b: "old_method" });
check("a scenario on another revision has the same result as an uncomputed scenario", otherRevision.isError && otherRevision.structuredContent.error.code === "scenario_not_computed", otherRevision);
const missing = await call(tok, "compare_risk_models", { book: "book_north", scenario_a: "base", scenario_b: "eth_-50" });
check("an uncomputed scenario is refused, never computed on demand", missing.isError && missing.structuredContent.error.code === "scenario_not_computed", missing);
const claims = (await call(tok, "compare_source_claims", { book: "book_north" })).structuredContent;
check("source disagreement shown with both values, never averaged", claims.claims.find((c) => c.claim_id === "cl-2").disagreement && claims.claims.find((c) => c.claim_id === "cl-2").sources.map((x) => x.value).join() === "2500.00,2440.00" && claims.claims_coverage === "complete"
  && !JSON.stringify(claims).includes("2470") && !claims.claims.some((c) => "statement" in c), claims.claims);

console.log("pagination and retries");
const p1 = (await call(tok, "get_trade_flows", { book: "book_north", limit: "3" })).structuredContent;
const p2 = (await call(tok, "get_trade_flows", { book: "book_north", limit: "3", cursor: p1.next_cursor })).structuredContent;
const p3 = (await call(tok, "get_trade_flows", { book: "book_north", limit: "3", cursor: p2.next_cursor })).structuredContent;
check("three pages cover seven flows once, last page has no cursor", [...p1.items, ...p2.items, ...p3.items].map((f) => f.id).join() === "F-1,F-2,F-3,F-4,F-5,F-6,F-7" && p3.next_cursor === null, null);
const retry = (await call(tok, "get_trade_flows", { book: "book_north", limit: "3", cursor: p1.next_cursor })).structuredContent;
check("retrying a page returns the same page", JSON.stringify(retry.items) === JSON.stringify(p2.items), null);
const lp = (await call(tok, "list_portfolios", { limit: "1" })).structuredContent;
const listTail = (await call(tok, "list_portfolios", { limit: "1", cursor: lp.next_cursor })).structuredContent;
check("list_portfolios uses the disclosed alias, skips restricted clients and labels the stale catalogue entry", lp.items[0].alias === "North"
  && lp.items[0].revision === "pr-north-2" && listTail.items[0].status === "stale_evidence" && listTail.items[0].book === "book_stale", { lp, listTail });
const rcpt = (await call(tok, "get_analysis_receipt", { run_id: "run_fixture_1" })).structuredContent;
check("receipt is scoped to the payer and the frozen revision, with no analysis text", rcpt.total === "0.0029025" && rcpt.revision === s.revision && rcpt.cutoff === s.cutoff
  && !JSON.stringify(rcpt).includes("analysis text") && Object.keys(rcpt.lines[0]).join() === "task,model,amount", rcpt);
check("the six pure reads, accepted incompatibility, pages and retry consumed exactly fourteen data units", dataQuota.used.get(g1.grant_id) === 14, dataQuota.used.get(g1.grant_id));
check("zero inference-ledger movement across all reads, pages and retries", JSON.stringify(ledger.snapshot()) === before && ledger.journal.length === 0, null);
check("a server given an AI binding is refused at construction, and the binding was never touched", aiRefused && aiTouches === 0, { aiRefused, aiTouches });

console.log("policy on every call");
const flowCursor = p1.next_cursor;
const viewer = grant({ user: "usr_viewer", books: ["book_north"], ownedBooks: ["book_north"] });
// (usr_viewer does not hold the book in the portfolio store)
check("a user who does not hold the book gets access_withdrawn", (await call(viewer.token_for_oauth_layer, "get_portfolio_snapshot", { book: "book_north" })).structuredContent.error.code === "access_withdrawn", null);
pstore.books.get("book_north").holders.add("usr_viewer");
pstore.payerRoles.get("pay_a").set("usr_viewer", "viewer");
check("a non-payer cannot read the usage receipt", (await call(viewer.token_for_oauth_layer, "get_analysis_receipt", { run_id: "run_fixture_1" })).structuredContent.error.code === "not_payer", null);
pstore.payerRoles.get("pay_a").set("usr_a", "viewer");
check("withdrawing the previous payer role removes access to the same receipt", (await call(tok, "get_analysis_receipt", { run_id: "run_fixture_1" })).structuredContent.error.code === "not_payer", null);
pstore.payerRoles.get("pay_a").set("usr_a", "payer_owner");
check("another grant cannot use this grant's cursor", (await call(viewer.token_for_oauth_layer, "get_trade_flows", { book: "book_north", cursor: flowCursor })).structuredContent.error.code === "invalid_cursor", null);
check("restricted client: refused", (await call(tok, "get_portfolio_snapshot", { book: "book_south" })).structuredContent.error.code === "restricted_client", null);
check("a book outside the grant (another tenant's): denied with the masked code", (await call(tok, "get_portfolio_snapshot", { book: "book_east" })).structuredContent.error.code === "not_available", null);
pstore.books.get("book_north").holders.delete("usr_a");
check("access removed after grant time → refused on the next call", (await call(tok, "get_portfolio_snapshot", { book: "book_north" })).structuredContent.error.code === "access_withdrawn", null);
check("…and its old cursor recovers nothing", (await call(tok, "get_trade_flows", { book: "book_north", cursor: flowCursor })).structuredContent.error.code === "access_withdrawn", null);
pstore.books.get("book_north").holders.add("usr_a");
pstore.books.get("book_north").client_restricted = true;
check("client restricted after grant time → refused", (await call(tok, "compare_source_claims", { book: "book_north" })).structuredContent.error.code === "restricted_client", null);
pstore.books.get("book_north").client_restricted = false;
const archive = pstore.books.get("book_stale");
archive.holders.delete("usr_a");
check("a list cursor is invalidated when the visible books change", (await call(tok, "list_portfolios", { cursor: lp.next_cursor })).structuredContent.error.code === "invalid_cursor", null);
archive.holders.add("usr_a");
const account = pstore.accountKinds.get("ten_fixture_a");
account.set("usr_a", "restricted");
check("plan rights are checked on every call before live data is returned", (await call(tok, "get_trade_flows", { book: "book_north", cursor: flowCursor })).structuredContent.error.code === "read_not_entitled", null);
account.set("usr_a", "pro");
pstore.sharedSources.delete("src_price_alt");
const partial = (await call(tok, "compare_source_claims", { book: "book_north" })).structuredContent;
check("withdrawing one source withholds its whole contested finding", partial.claims_coverage === "partial" && !partial.claims.some((c) => c.claim_id === "cl-2"), partial);
pstore.sharedSources.add("src_price_alt");
pstore.sharedSources.delete("src_price_fixture");
const withheld = (await call(tok, "get_trade_flows", { book: "book_north", cursor: flowCursor })).structuredContent;
check("withdrawn aggregate provenance blocks the read before a cursor can recover rows", withheld.status === "evidence_unavailable" && !withheld.items, withheld);
pstore.sharedSources.add("src_price_fixture");
G.revokeGrant(gs, g1.grant_id, { user: "usr_a", now: clock });
check("withdrawn grant: 401 before any data", (await rpc(tok, "tools/call", { name: "get_trade_flows", arguments: { book: "book_north", cursor: flowCursor } })).status === 401, null);
const g2 = grant({ expires_at: clock + H });
clock += 2 * H;
check("expired grant: 401", (await rpc(g2.token_for_oauth_layer, "tools/call", { name: "get_portfolio_snapshot", arguments: { book: "book_north" } })).status === 401, null);
const pinned = grant({ books: ["book_north"], revision: "pr-north-1" });
const ps = (await call(pinned.token_for_oauth_layer, "get_portfolio_snapshot", { book: "book_north" })).structuredContent;
check("a pinned grant reads its superseded revision", ps.revision === "pr-north-1" && ps.correction.status === "superseded", ps.correction);
const historicCalls = await Promise.all([
  call(pinned.token_for_oauth_layer, "list_portfolios"),
  call(pinned.token_for_oauth_layer, "get_trade_flows", { book: "book_north" }),
  call(pinned.token_for_oauth_layer, "compare_source_claims", { book: "book_north" }),
  call(pinned.token_for_oauth_layer, "get_analysis_receipt", { run_id: "run_fixture_1" }),
]);
const [historicList, historicFlow, historicClaim, historicReceipt] = historicCalls.map((r) => r.structuredContent);
check("listing, flows, claims and receipts respect the same explicit historical revision", historicList.items[0].revision === ps.revision
  && historicFlow.items.map((row) => row.id).join() === "F-0" && historicClaim.claims[0].sources[0].value === "0.8500"
  && historicReceipt.error.code === "not_available", { historicList, historicFlow, historicClaim, historicReceipt });

console.log("changes during asynchronous data metering");
const pending = grant({ books: ["book_north"], revision: "pr-north-2" });
const consume = dataQuota.consume;
let enterMeter;
const metering = new Promise((resolve) => { enterMeter = resolve; });
let finishMeter;
const allowedQuota = new Promise((resolve) => { finishMeter = resolve; });
dataQuota.consume = () => { enterMeter(); return allowedQuota; };
const request = call(pending.token_for_oauth_layer, "get_analysis_receipt", { run_id: "run_fixture_1" });
await metering;
pstore.payerRoles.get("pay_a").set("usr_a", "viewer");
finishMeter({ ok: true });
check("current payer access is checked again after the quota wait", (await request).structuredContent.error.code === "not_payer", null);
pstore.payerRoles.get("pay_a").set("usr_a", "payer_owner");
dataQuota.consume = async () => {
  G.revokeGrant(gs, pending.grant_id, { user: "usr_a", now: clock });
  return { ok: true };
};
check("a grant revoked while metering returns 401 and no portfolio data", (await rpc(pending.token_for_oauth_layer, "tools/call",
  { name: "get_portfolio_snapshot", arguments: { book: "book_north" } })).status === 401, null);
dataQuota.consume = consume;

console.log("typed results instead of paid fallbacks");
const g3 = grant();
const st = (await call(g3.token_for_oauth_layer, "get_portfolio_snapshot", { book: "book_stale" })).structuredContent;
check("stale evidence → status stale_evidence, values withheld, no run started", st.status === "stale_evidence" && !("holdings" in st) && /No run was started/.test(st.next_step), st);
{
  // One allowance per customer (#798): what one connection used is gone for the next one.
  const left = 3, spentNow = [...dataQuota.spent.values()].reduce((x, y) => x + y, 0), first = grant(), second = grant();
  dataQuota.setLimit(spentNow + left);
  const ask = async (g) => (await call(g.token_for_oauth_layer, "get_portfolio_snapshot", { book: "book_north" })).structuredContent.status;
  const seen = [];
  for (let i = 0; i < 12 && seen.at(-1) !== "data_quota_exhausted"; i++) seen.push(await ask(first));
  check("a second connection of the same customer brings no data allowance of its own", dataQuota.spent.size === 1 && seen.length > 1 && seen.at(-1) === "data_quota_exhausted" && await ask(second) === "data_quota_exhausted" && !dataQuota.used.has(second.grant_id), { seen, spent: [...dataQuota.spent] });
}
dataQuota.setLimit(0);
const dq = await call(g3.token_for_oauth_layer, "get_portfolio_snapshot", { book: "book_north" });
check("depleted data quota → data_quota_exhausted with an empty evidence envelope", dq.structuredContent.status === "data_quota_exhausted"
  && dq.structuredContent.revision === null && dq.structuredContent.coverage === null && dq.structuredContent.cutoff === null
  && dq.structuredContent.provenance.length === 0 && dq.structuredContent.retry_after_s === 3600 && !("holdings" in dq.structuredContent), dq.structuredContent);
dataQuota.consume = async () => { throw new Error("synthetic counter unavailable"); };
const meterUnavailable = (await call(g3.token_for_oauth_layer, "get_trade_flows", { book: "book_north" })).structuredContent;
check("an unavailable data counter withholds output and cursors", meterUnavailable.status === "data_quota_unavailable" && !meterUnavailable.items && !("next_cursor" in meterUnavailable), meterUnavailable);
dataQuota.consume = consume;
const receipt = pstore.receipts.get("run_fixture_1");
const lines = receipt.lines;
receipt.lines = Array(21).fill(lines[0]);
const rowLimit = (await call(g3.token_for_oauth_layer, "get_analysis_receipt", { run_id: "run_fixture_1" })).structuredContent;
check("receipts above the published row budget withhold every line", rowLimit.status === "result_exceeds_budget" && !rowLimit.lines, rowLimit);
receipt.lines = lines;
check("still zero inference-ledger movement and no AI access", JSON.stringify(ledger.snapshot()) === before && aiTouches === 0, null);
const logText = JSON.stringify(gs.log);
check("audit log carries opaque refs only (no book id, note or address)", !/book_north|advisor|0x0000/.test(logText) && gs.log.some((e) => e.tool === "get_portfolio_snapshot"), null);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
