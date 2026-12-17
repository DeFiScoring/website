// #800 read-only MCP server, consent and revocation. Synthetic only; no host is contacted.
// Ratings tools use the #797 resolver (PR #898 when present, else the contract double).
// Recovered from S15's stranded branch and ported (S10).
import { createMcpServer, TOOLS, PROTOCOL_VERSIONS, MASKED } from "../worker/mcp/server.js";
import * as G from "../worker/lib/mcp-grants.js";
import { loadResolver, memoryStore, tenantOf, REV, NOW } from "./fixtures/connectors/resolver.mjs";
import { readFileSync } from "node:fs";

let pass = 0, fail = 0;
const check = (n, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "  ✓" : "  ✗"} ${n}${ok ? "" : "  → " + JSON.stringify(d)?.slice(0, 500)}`); };
const H = 3600_000, DAY = 24 * H;
let clock = NOW;
let seq = 0;
const random = (n) => (++seq).toString(16).padStart(n * 2, "0").slice(-n * 2);
const R = await loadResolver();
console.log(`ratings resolver: ${R.IMPL}`);
const store = memoryStore();
const gs = G.emptyGrantStore();
const tenants = new Map([["tn_a", { id: "tn_a", strict: false }], ["tn_strict", { id: "tn_strict", strict: true }]]);
const quota = { taken: 0, async take() { this.taken++; return { ok: true }; } };
const reports = new Map([["rpt_ex104_1", { book: "bk_ex104", tenant: "tn_a", status: "ready", version: REV.digest, contents: "must never leave" }],
  ["rpt_other_1", { book: "bk_other", tenant: "tn_b", status: "ready", version: "sha256:" + "9".repeat(64) }]]);
const server = createMcpServer({ resource: "https://mcp.invalid/mcp", authorizationServers: ["https://auth.invalid"], allowedOrigins: ["https://claude.ai"],
  ratings: R, store, reports, grants: gs, tenants, quota, now: () => clock });
const claude = { id: "host_claude", name: "Claude", external: true };
const rpc = async (token, method, params, { headers = {} } = {}) => {
  const res = await server.fetch(new Request("https://mcp.invalid/mcp", { method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++seq, method, params }) }));
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null };
};
const call = (token, name, args) => rpc(token, "tools/call", { name, arguments: args });
// REST side: the same resolver with a tenant holding the same books and kinds.
const restTenant = (books) => tenantOf({ id: "tn_a", books, kinds: books.length ? ["wallet", "protocol", "asset", "portfolio"] : ["protocol", "asset"] });

console.log("construction");
check("a Workers AI / ledger / payment dependency is refused at construction", ["AI", "ledger", "payments"].every((k) => { try { createMcpServer({ ratings: R, [k]: {} }); return false; } catch (e) { return /refuses/.test(e.message); } }));
check("the #797 resolver is required", (() => { try { createMcpServer({}); return false; } catch (e) { return /resolver/.test(e.message); } })());

console.log("discovery");
const meta = await (await server.fetch(new Request("https://mcp.invalid/.well-known/oauth-protected-resource"))).json();
check("protected-resource metadata names the resource, auth server and scopes", meta.resource === "https://mcp.invalid/mcp" && meta.authorization_servers[0] === "https://auth.invalid" && meta.scopes_supported.length === 4 && meta.bearer_methods_supported.join() === "header", meta);
const anon = await rpc(null, "initialize", { protocolVersion: "2025-06-18" });
check("no token → 401 with a resource_metadata challenge", anon.status === 401 && /resource_metadata="https:\/\/mcp\.invalid\/\.well-known\/oauth-protected-resource"/.test(anon.headers.get("www-authenticate")), anon.headers.get("www-authenticate"));
check("GET /mcp (server stream) is not offered", (await server.fetch(new Request("https://mcp.invalid/mcp"))).status === 405);

console.log("consent: public-only default, preview, cancel");
const pub = G.proposeGrant(gs, { tenant: tenants.get("tn_a"), user: "usr_a", host: claude, scopes: ["rating:read"], expires_at: clock + 30 * DAY, now: clock, random, ownedBooks: ["bk_ex104"] });
check("default grant is public-only (no book)", pub.ok && pub.preview.mode === "public_only" && pub.preview.books.length === 0, pub.preview);
check("the preview lists exactly what may leave and what never does", pub.preview.tools.join() === "get_rating" && pub.preview.outgoing_fields.get_rating.includes("rating.value") && pub.preview.never_shared.includes("wallet address") && pub.preview.hosted_inference_tokens === 0, pub.preview);
G.cancelProposal(gs, pub.proposal_id);
check("cancelling the proposal issues nothing", G.confirmGrant(gs, pub.proposal_id, { user: "usr_a", now: clock, random }).code === "no_proposal" && gs.grants.size === 0);
check("a book the user does not hold cannot be granted", G.proposeGrant(gs, { tenant: tenants.get("tn_a"), user: "usr_a", host: claude, books: ["bk_other"], scopes: ["rating:read"], expires_at: clock + DAY, now: clock, random, ownedBooks: ["bk_ex104"] }).code === "book_not_permitted");
check("a strict tenant cannot grant an external host", G.proposeGrant(gs, { tenant: tenants.get("tn_strict"), user: "usr_s", host: claude, scopes: ["rating:read"], expires_at: clock + DAY, now: clock, random, ownedBooks: [] }).code === "strict_tenant_blocks_external_host");
check("expiry above 90 days is refused", G.proposeGrant(gs, { tenant: tenants.get("tn_a"), user: "usr_a", host: claude, scopes: ["rating:read"], expires_at: clock + 91 * DAY, now: clock, random, ownedBooks: [] }).code === "invalid_expiry");

console.log("mock connect → ask → inspect → revoke → retry");
const p1 = G.proposeGrant(gs, { tenant: tenants.get("tn_a"), user: "usr_a", host: claude, books: ["bk_ex104"], scopes: ["rating:read", "evidence:read", "stress:run", "report:status"], expires_at: clock + 30 * DAY, now: clock, random, ownedBooks: ["bk_ex104"] });
const c1 = G.confirmGrant(gs, p1.proposal_id, { user: "usr_a", now: clock, random });
const tok = c1.token_for_oauth_layer;
const init = await rpc(tok, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fixture-client", version: "0" } });
check("connect: initialize negotiates 2025-06-18 and offers tools only", init.status === 200 && init.body.result.protocolVersion === "2025-06-18" && Object.keys(init.body.result.capabilities).join() === "tools", init.body);
check("an unknown requested version falls back to the newest supported", (await rpc(tok, "initialize", { protocolVersion: "1999-01-01" })).body.result.protocolVersion === PROTOCOL_VERSIONS[0]);
check("an unsupported MCP-Protocol-Version header → 400", (await rpc(tok, "ping", {}, { headers: { "mcp-protocol-version": "1999-01-01" } })).status === 400);
const list = await rpc(tok, "tools/list", {});
check("exactly four tools, all read-only and non-destructive", list.body.result.tools.map((t) => t.name).sort().join() === "get_evidence,get_rating,get_report_status,stress_position" && list.body.result.tools.every((t) => t.annotations.readOnlyHint && !t.annotations.destructiveHint), list.body);
const ask = await call(tok, "stress_position", { book: "bk_ex104", report_revision: REV.digest, shock: "-0.15" });
const sc = ask.body.result.structuredContent;
check("ask: EX-104 baseline 1.25, −15% → 1.0625", sc.scenarios[0].markets[0].health_factor === "1.25" && sc.scenarios[1].markets[0].health_factor === "1.0625", ask.body);
const rest = await R.postStress({ tenant: restTenant(["bk_ex104"]), store, rawBody: JSON.stringify({ book_id: "bk_ex104", report_revision: REV.digest, scenarios: [{ id: "baseline", shock: "0" }, { id: "shock", shock: "-0.15" }] }), nowMs: clock });
check("structured content equals the REST result exactly (values, assumptions, cutoff, revision)", JSON.stringify(sc) === JSON.stringify(rest.body), { mcp: sc, rest: rest.body });
check("the text separates the deterministic number from any model explanation", /Deterministic health factor/.test(ask.body.result.content[0].text) && /not part of the DeFi Scoring result/.test(ask.body.result.content[0].text), ask.body.result.content[0].text);
const rr = await call(tok, "get_rating", { kind: "asset", subject: "sub_asset00001" });
const restR = await R.getRating({ tenant: restTenant(["bk_ex104"]), store, kind: "asset", subjectId: "sub_asset00001", asOf: null, nowMs: clock });
check("get_rating: identical to REST (value, citations, staleness, coverage, digest)", JSON.stringify(rr.body.result.structuredContent) === JSON.stringify(restR.body), { mcp: rr.body.result.structuredContent, rest: restR.body });
const nullR = await call(tok, "get_rating", { kind: "protocol", subject: "sub_protocol01" });
check("a null rating is described as unavailable with its reason, never 0", nullR.body.result.structuredContent.rating.value === null && /No rating value \(unavailable\): insufficient/.test(nullR.body.result.content[0].text) && !/ 0 /.test(nullR.body.result.content[0].text), nullR.body.result);
const staleR = await call(tok, "get_rating", { kind: "asset", subject: "sub_asset00004" });
check("stale evidence → explicit typed refusal with retry, no value", staleR.body.result.isError && staleR.body.result.structuredContent.error.code === "stale" && staleR.body.result.structuredContent.error.retry_after_s > 0, staleR.body.result);
const inspect = await call(tok, "get_evidence", { id: "ev_pos_c1" });
const restE = await R.getEvidence({ tenant: restTenant(["bk_ex104"]), store, id: "ev_pos_c1" });
check("inspect: evidence via MCP equals REST", JSON.stringify(inspect.body.result.structuredContent) === JSON.stringify(restE.body), inspect.body.result);
const rep = await call(tok, "get_report_status", { report_id: "rpt_ex104_1" });
check("report status returns only id, status and version (never contents)", JSON.stringify(Object.keys(rep.body.result.structuredContent).sort()) === '["report_id","status","version"]' && !JSON.stringify(rep.body).includes("must never leave"), rep.body.result.structuredContent);
G.revokeGrant(gs, c1.grant_id, { user: "usr_a", now: clock });
const retry = await call(tok, "get_rating", { kind: "asset", subject: "sub_asset00001" });
check("revoke: the next call is refused with 401 and no payload", retry.status === 401 && !JSON.stringify(retry.body).includes("68.25"), retry);
check("the Connections list shows the grant as revoked without a token", G.listGrants(gs, "usr_a", clock).find((g) => g.grant_id === c1.grant_id).state === "revoked" && !JSON.stringify(G.listGrants(gs, "usr_a", clock)).includes("mcp_"));

console.log("refusals carry no private payload and reveal nothing about other tenants");
const mk = (o) => { const p = G.proposeGrant(gs, { tenant: tenants.get("tn_a"), user: "usr_a", host: claude, books: [], scopes: ["rating:read"], expires_at: clock + DAY, now: clock, random, ownedBooks: ["bk_ex104"], ...o }); return G.confirmGrant(gs, p.proposal_id, { user: "usr_a", now: clock, random }).token_for_oauth_layer; };
const pubTok = mk({});
const priv = await call(pubTok, "get_rating", { kind: "wallet", subject: "sub_wallet0001" });
check("public-only grant: a book rating → isError not_available, no value", priv.body.result.isError && priv.body.result.structuredContent.error.code === "not_available" && !JSON.stringify(priv.body).includes("72.5"), priv.body);
const kindOnly = await call(pubTok, "get_rating", { kind: "wallet", subject: "sub_wallet0003" });
check("public-only grant: a wallet subject outside any book is refused by kind (not_available)", kindOnly.body.result.isError && kindOnly.body.result.structuredContent.error.code === "not_available", kindOnly.body.result);
check("public-only grant still reads public ratings", (await call(pubTok, "get_rating", { kind: "asset", subject: "sub_asset00001" })).body.result.structuredContent.rating.value === "68.25");
const bookTok = mk({ books: ["bk_ex104"], purpose: "ratings_lookup" });
const foreign = await call(bookTok, "get_rating", { kind: "wallet", subject: "sub_wallet0002" });
const absent = await call(bookTok, "get_rating", { kind: "wallet", subject: "sub_wallet9999" });
check("another tenant's subject and a nonexistent one answer identically (no existence oracle)",
  JSON.stringify(foreign.body.result) === JSON.stringify(absent.body.result) && foreign.body.result.structuredContent.error.code === "not_available", { foreign: foreign.body.result, absent: absent.body.result });
const restricted = await call(bookTok, "get_rating", { kind: "asset", subject: "sub_asset00003" });
check("a subject without API rights answers not_available too", restricted.body.result.structuredContent.error.code === "not_available", restricted.body.result);
check("every masked code is one the resolver can return", MASKED.every((c) => ["not_found", "book_denied", "denied_book", "grant_missing", "data_rights", "cross_book_evidence"].includes(c)));
const scopeless = await call(pubTok, "stress_position", { book: "bk_ex104", report_revision: REV.digest, shock: "-0.15" });
check("missing tool scope → 403 insufficient_scope challenge, no payload", scopeless.status === 403 && /insufficient_scope/.test(scopeless.headers.get("www-authenticate")) && !JSON.stringify(scopeless.body).includes("1.0625"), scopeless);
check("tools/list hides tools the grant cannot call", (await rpc(pubTok, "tools/list", {})).body.result.tools.map((t) => t.name).join() === "get_rating");
check("unknown scope cannot be proposed", G.proposeGrant(gs, { tenant: tenants.get("tn_a"), user: "usr_a", host: claude, scopes: ["admin:write"], expires_at: clock + DAY, now: clock, random, ownedBooks: [] }).code === "invalid_scope");
const otherRep = await call(mk({ books: ["bk_ex104"], scopes: ["report:status"] }), "get_report_status", { report_id: "rpt_other_1" });
check("another tenant's report → not_found (same as a missing id)", otherRep.body.result.structuredContent.error.code === "not_available", otherRep.body.result);
const expTok = mk({ expires_at: clock + H });
clock += 2 * H;
const exp = await call(expTok, "get_rating", { kind: "asset", subject: "sub_asset00001" });
check("expired grant → 401, no payload", exp.status === 401 && exp.body.error === "expired", exp.body);
clock -= 2 * H;
check("a made-up token → 401", (await call("mcp_" + "0".repeat(48), "get_rating", { kind: "asset", subject: "sub_asset00001" })).status === 401);
tenants.set("tn_a", { id: "tn_a", strict: true });
const strictNow = await call(pubTok, "get_rating", { kind: "asset", subject: "sub_asset00001" });
check("a tenant that turns strict blocks an existing external grant at once", strictNow.status === 403 && strictNow.body.error === "strict_tenant_blocks_external_host", strictNow);
tenants.set("tn_a", { id: "tn_a", strict: false });
check("a foreign browser Origin is refused (DNS rebinding guard)", (await rpc(pubTok, "ping", {}, { headers: { origin: "https://evil.invalid" } })).status === 403);
check("JSON-RPC batch arrays are refused", (await (await server.fetch(new Request("https://mcp.invalid/mcp", { method: "POST", headers: { authorization: `Bearer ${pubTok}` }, body: "[]" }))).json()).error.code === -32600);
check("extra tool arguments are refused (no smuggled book or scope)", (await call(pubTok, "get_rating", { kind: "asset", subject: "sub_asset00001", books: ["bk_other"] })).body.error.code === -32602);
const stressTok = mk({ books: ["bk_ex104"], scopes: ["stress:run"] });
check("a shock outside [-0.95, 0] is refused by the schema", (await call(stressTok, "stress_position", { book: "bk_ex104", report_revision: REV.digest, shock: "-15" })).body.error?.code === -32602);

console.log("a host request cannot change permissions or publications");
const before = JSON.stringify([...gs.grants.values()]);
const attempts = [
  await rpc(pubTok, "grants/update", { books: ["bk_ex104"] }),
  await call(pubTok, "set_permission", { book: "bk_ex104" }),
  await call(pubTok, "publish_rating", { subject: "sub_asset00001" }),
  await rpc(pubTok, "resources/write", { uri: "x" }),
];
check("write-shaped methods and tools are rejected", attempts.every((a) => a.body.error && [-32601, -32602].includes(a.body.error.code)), attempts.map((a) => a.body));
check("grants are unchanged", JSON.stringify([...gs.grants.values()]) === before);
check("no tool name suggests export, signing, lending, trading or writing", !TOOLS.some((t) => /export|sign|lend|trade|write|transfer|swap|set_|update|delete/.test(t.name)), TOOLS.map((t) => t.name));

console.log("default disclosure");
const everything = JSON.stringify([ask.body, rr.body, inspect.body, rep.body]);
check("no raw upstream body, internal note, identity or report content leaves", !/0x[0-9a-f]{40}|usr_a|internal only|must never leave|raw_upstream/.test(everything));
const paths = (o, pre = "") => Array.isArray(o) ? (o.length ? o.flatMap((x) => (x !== null && typeof x === "object") ? paths(x, pre + "[]") : [pre + "[]"]) : [pre + "[]"])
  : Object.entries(o).flatMap(([k, v]) => (v !== null && typeof v === "object") ? paths(v, pre ? `${pre}.${k}` : k).concat(Object.keys(v).length === 0 ? [pre ? `${pre}.${k}` : k] : []) : [pre ? `${pre}.${k}` : k]);
const covered = (tool, p) => G.OUTGOING_FIELDS[tool].some((f) => p === f || f.startsWith(p + ".") || f.startsWith(p + "[]") || p.startsWith(f + ".") || p.startsWith(f + "[]") || (f.endsWith("[]") && p.startsWith(f.slice(0, -2))));
const uncovered = [["stress_position", sc], ["get_rating", rr.body.result.structuredContent], ["get_evidence", inspect.body.result.structuredContent], ["get_report_status", rep.body.result.structuredContent]]
  .flatMap(([t, b]) => paths(b).filter((p) => !covered(t, p)).map((p) => `${t}:${p}`));
check("every structured field path is listed in the consent preview", uncovered.length === 0, uncovered);
const logText = JSON.stringify(gs.log);
check("the activity log has tool, outcome and opaque refs only (no token, no subject id, no values)", gs.log.some((l) => l.tool === "stress_position" && l.outcome === "ok" && /^ref_/.test(l.ref)) && !logText.includes(tok) && !logText.includes("sub_asset00001") && !logText.includes("1.0625"), gs.log.slice(-3));
check("quota is taken from the grant's tenant on reads", quota.taken > 0);

console.log("versioned MCP contract");
const { mcpSchema, SCHEMA_PATH } = await import("../scripts/mcp-schema.mjs");
const committed = JSON.parse(readFileSync(new URL("../" + SCHEMA_PATH, import.meta.url), "utf8"));
check("docs/api/v2/mcp-tools.schema.json matches the code (regenerate with node scripts/mcp-schema.mjs --write)", JSON.stringify(committed) === JSON.stringify(mcpSchema()));
check("every tool in the contract has a scope, an input schema without extra properties and listed outgoing fields",
  committed.tools.length === 10 && committed.tools.every((t) => t.scope && t.inputSchema.additionalProperties === false && t.outgoing_fields?.length && t.annotations.readOnlyHint === true));

check("each ratings tool declares scope, data budget and where status, coverage, cutoff, revision and provenance sit (#867)",
  TOOLS.every((t) => t._meta && t._meta.scope === G.TOOL_SCOPE[t.name] && t._meta.data_budget && ["status", "coverage", "cutoff", "revision", "provenance"].every((k) => k in t._meta.result)));

console.log("compatibility table");
const compat = readFileSync(new URL("../docs/api/v2/mcp.md", import.meta.url), "utf8");
check("ChatGPT, Claude and a generic client are listed", /ChatGPT/.test(compat) && /Claude/.test(compat) && /[Gg]eneric/.test(compat));
check("no real-host row is marked verified (only mock_verified or unverified)", (compat.match(/^\| (ChatGPT|Claude|Generic)[^\n]*$/gm) || []).every((r) => /unverified|mock_verified/.test(r) && !/\| verified/.test(r)) && (compat.match(/^\| (ChatGPT|Claude|Generic)/gm) || []).length >= 3);
check("the doc never asks for an API key in chat", !/paste (your|the) (api )?key/i.test(compat));

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
