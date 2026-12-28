// #800 read-only MCP server, consent and revocation. Synthetic only; no host is contacted.
import { createMcpServer, TOOLS, PROTOCOL_VERSIONS } from "../worker/mcp/server.js";
import * as G from "../worker/lib/mcp-grants.js";
import * as V from "../worker/lib/ratings-v2.js";
import { buildStore, quotaCounter, AUTH_A, T0 } from "./fixtures/distribution/store.mjs";
import { readFileSync } from "node:fs";

let pass = 0, fail = 0;
const check = (n, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "  ✓" : "  ✗"} ${n}${ok ? "" : "  → " + JSON.stringify(d)}`); };
const H = 3600_000, DAY = 24 * H;
let clock = T0 + 2 * H;
let seq = 0;
const random = (n) => (++seq).toString(16).padStart(n * 2, "0").slice(-n * 2);
const { S, EX104, store } = buildStore();
const gs = G.emptyGrantStore();
const tenants = new Map([["ten_fixture_a", { id: "ten_fixture_a", strict: false }], ["ten_strict", { id: "ten_strict", strict: true }]]);
const server = createMcpServer({ resource: "https://mcp.invalid/mcp", authorizationServers: ["https://auth.invalid"], allowedOrigins: ["https://claude.ai"],
  store, grants: gs, tenants, quota: quotaCounter({ limit: 1000 }), now: () => clock, mayRead: () => true });
const claude = { id: "host_claude", name: "Claude", external: true };
const rpc = async (token, method, params, { headers = {} } = {}) => {
  const res = await server.fetch(new Request("https://mcp.invalid/mcp", { method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++seq, method, params }) }));
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null };
};
const call = (token, name, args) => rpc(token, "tools/call", { name, arguments: args });
const restCtx = (books) => ({ auth: { ...AUTH_A, books }, quota: quotaCounter(), now: clock });

console.log("discovery");
const meta = await (await server.fetch(new Request("https://mcp.invalid/.well-known/oauth-protected-resource"))).json();
check("protected-resource metadata names the resource, auth server and scopes", meta.resource === "https://mcp.invalid/mcp" && meta.authorization_servers[0] === "https://auth.invalid" && meta.scopes_supported.length === 4 && meta.bearer_methods_supported.join() === "header", meta);
const anon = await rpc(null, "initialize", { protocolVersion: "2025-06-18" });
check("no token → 401 with a resource_metadata challenge", anon.status === 401 && /resource_metadata="https:\/\/mcp\.invalid\/\.well-known\/oauth-protected-resource"/.test(anon.headers.get("www-authenticate")), anon.headers.get("www-authenticate"));
check("GET /mcp (server stream) is not offered", (await server.fetch(new Request("https://mcp.invalid/mcp"))).status === 405, null);

console.log("consent: public-only default, preview, cancel");
const pub = G.proposeGrant(gs, { tenant: tenants.get("ten_fixture_a"), user: "usr_a", host: claude, scopes: ["rating:read"], expires_at: clock + 30 * DAY, now: clock, random, ownedBooks: ["book_north"] });
check("default grant is public-only (no book)", pub.ok && pub.preview.mode === "public_only" && pub.preview.books.length === 0, pub.preview);
check("the preview lists exactly what may leave and what never does", pub.preview.tools.join() === "get_rating" && pub.preview.outgoing_fields.get_rating.includes("rating.value") && pub.preview.never_shared.includes("wallet address"), pub.preview);
check("only the proposal owner may manage consent", !G.cancelProposal(gs, pub.proposal_id, { user: "usr_other" }).cancelled
  && G.confirmGrant(gs, pub.proposal_id, { user: "usr_other", now: clock, random }).code === "not_proposal_owner", null);
G.cancelProposal(gs, pub.proposal_id, { user: "usr_a" });
check("cancelling the proposal issues nothing", G.confirmGrant(gs, pub.proposal_id, { user: "usr_a", now: clock, random }).code === "no_proposal" && gs.grants.size === 0, null);
check("a book the user does not hold cannot be granted", G.proposeGrant(gs, { tenant: tenants.get("ten_fixture_a"), user: "usr_a", host: claude, books: ["book_south"], scopes: ["rating:read"], expires_at: clock + DAY, now: clock, random, ownedBooks: ["book_north"] }).code === "book_not_permitted", null);
check("a strict tenant cannot grant an external host", G.proposeGrant(gs, { tenant: tenants.get("ten_strict"), user: "usr_s", host: claude, scopes: ["rating:read"], expires_at: clock + DAY, now: clock, random, ownedBooks: [] }).code === "strict_tenant_blocks_external_host", null);
check("expiry above 90 days is refused", G.proposeGrant(gs, { tenant: tenants.get("ten_fixture_a"), user: "usr_a", host: claude, scopes: ["rating:read"], expires_at: clock + 91 * DAY, now: clock, random, ownedBooks: [] }).code === "invalid_expiry", null);
const shortProposal = G.proposeGrant(gs, { tenant: tenants.get("ten_fixture_a"), user: "usr_a", host: claude,
  scopes: ["rating:read"], expires_at: clock + 1000, now: clock, random, ownedBooks: [] });
check("an expired grant cannot be issued by confirming its proposal",
  G.confirmGrant(gs, shortProposal.proposal_id, { user: "usr_a", now: clock + 1000, random }).code === "proposal_expired", null);

console.log("mock connect → ask → inspect → revoke → retry");
const p1 = G.proposeGrant(gs, { tenant: tenants.get("ten_fixture_a"), user: "usr_a", host: claude, books: ["book_north"], scopes: ["rating:read", "evidence:read", "stress:run", "report:status"], expires_at: clock + 30 * DAY, now: clock, random, ownedBooks: ["book_north"] });
const c1 = G.confirmGrant(gs, p1.proposal_id, { user: "usr_a", now: clock, random });
const tok = c1.token_for_oauth_layer;
const init = await rpc(tok, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fixture-client", version: "0" } });
check("connect: initialize negotiates 2025-06-18 and offers tools only", init.status === 200 && init.body.result.protocolVersion === "2025-06-18" && Object.keys(init.body.result.capabilities).join() === "tools", init.body);
check("an unknown requested version falls back to the newest supported", (await rpc(tok, "initialize", { protocolVersion: "1999-01-01" })).body.result.protocolVersion === PROTOCOL_VERSIONS[0], null);
check("an unsupported MCP-Protocol-Version header → 400", (await rpc(tok, "ping", {}, { headers: { "mcp-protocol-version": "1999-01-01" } })).status === 400, null);
const list = await rpc(tok, "tools/list", {});
check("exactly four tools, all read-only and non-destructive", list.body.result.tools.map((t) => t.name).sort().join() === "get_evidence,get_rating,get_report_status,stress_position" && list.body.result.tools.every((t) => t.annotations.readOnlyHint && !t.annotations.destructiveHint), list.body);
const ask = await call(tok, "stress_position", { position: S.position, shock_pct: "-15" });
const rest = V.postStress(restCtx(["book_north"]), store, { position: S.position, shock_pct: "-15" });
check("ask: −15% on EX-104 → 1.0625", ask.body.result.structuredContent.health_factor.value === "1.0625", ask.body);
check("structured content equals the REST result (same digest, assumptions, evidence)", ask.body.result.structuredContent.digest === rest.body.digest && JSON.stringify(ask.body.result.structuredContent.assumptions) === JSON.stringify(rest.body.assumptions), null);
const historicalStress = { position: S.position, shock_pct: "-15", as_of: new Date(clock - 1000).toISOString() };
const restHistorical = await V.routeV2(new Request("https://sandbox.invalid/v2/stress", { method: "POST", body: JSON.stringify(historicalStress) }),
  { store, ctxFor: () => restCtx(["book_north"]) });
const mcpHistorical = await call(tok, "stress_position", historicalStress);
check("historical stress has the same response through both adapters", restHistorical.ok
  && JSON.stringify(await restHistorical.json()) === JSON.stringify(mcpHistorical.body.result.structuredContent), null);
check("the text separates the deterministic number from any model explanation", /Deterministic health factor/.test(ask.body.result.content[0].text) && /not part of the DeFi Scoring result/.test(ask.body.result.content[0].text), ask.body.result.content[0].text);
const rr = await call(tok, "get_rating", { kind: "asset", subject: S.asset });
const restR = V.getRating(restCtx(["book_north"]), store, { kind: "asset", subject: S.asset });
check("get_rating: same value, citations (evidence) and staleness fields as REST", rr.body.result.structuredContent.digest === restR.body.digest && rr.body.result.structuredContent.evidence.id === restR.body.evidence.id && rr.body.result.structuredContent.timing.as_of === restR.body.timing.as_of, null);
const nullR = await call(tok, "get_rating", { kind: "protocol", subject: S.protocol });
check("a null rating is described as unavailable with its reason", nullR.body.result.structuredContent.rating.value === null && /No rating value: insufficient/.test(nullR.body.result.content[0].text), nullR.body.result);
const inspect = await call(tok, "get_evidence", { id: EX104 });
check("inspect: evidence EX-104 via MCP equals REST", inspect.body.result.structuredContent.digest === V.getEvidence(restCtx(["book_north"]), store, { id: EX104 }).body.digest, null);
const rep = await call(tok, "get_report_status", { report_id: "rpt_fixture_north_1" });
check("report status returns only id, status and version", JSON.stringify(Object.keys(rep.body.result.structuredContent).sort()) === '["report_id","status","version"]', rep.body.result.structuredContent);
const limited = createMcpServer({
  resource: "https://mcp.invalid/mcp", authorizationServers: ["https://auth.invalid"],
  store, grants: gs, tenants, quota: quotaCounter({ limit: 1 }), now: () => clock, mayRead: () => true,
});
const statusRequest = () => new Request("https://mcp.invalid/mcp", { method: "POST",
  headers: { authorization: `Bearer ${tok}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "get_report_status", arguments: { report_id: "rpt_fixture_north_1" } } }),
});
const firstStatus = await (await limited.fetch(statusRequest())).json();
const nextStatus = await (await limited.fetch(statusRequest())).json();
check("report status observes the read quota", firstStatus.result.structuredContent.status
  && nextStatus.result.structuredContent.error.code === "quota_exhausted"
  && !("report_id" in nextStatus.result.structuredContent), null);
{
  // One allowance per customer (#798): an API key and an assistant connection use the same count.
  const quota = quotaCounter({ limit: 2 });
  const both = createMcpServer({ resource: "https://mcp.invalid/mcp", authorizationServers: ["https://auth.invalid"], store, grants: gs, tenants, quota, now: () => clock, mayRead: () => true });
  const code = async () => (await (await both.fetch(statusRequest())).json()).result.structuredContent.error?.code ?? "ok";
  const rest = () => V.getRating({ ...restCtx(["book_north"]), quota }, store, { kind: "asset", subject: S.asset }).code ?? "ok";
  check("an API key and an assistant connection of one customer share the daily limit", rest() === "ok" && await code() === "ok" && await code() === "quota_exhausted" && rest() === "quota_exhausted" && quota.spent.size === 1 && quota.used.size === 2, [...quota.spent]);
}
G.revokeGrant(gs, c1.grant_id, { user: "usr_a", now: clock });
const retry = await call(tok, "get_rating", { kind: "asset", subject: S.asset });
check("revoke: the next call is refused with 401 and no payload", retry.status === 401 && !JSON.stringify(retry.body).includes("68.25"), retry);
check("the Connections list shows the grant as revoked without a token", G.listGrants(gs, "usr_a", clock).find((g) => g.grant_id === c1.grant_id).state === "revoked" && !JSON.stringify(G.listGrants(gs, "usr_a", clock)).includes("mcp_"), null);

console.log("refusals carry no private payload");
const mk = (o) => { const p = G.proposeGrant(gs, { tenant: tenants.get("ten_fixture_a"), user: "usr_a", host: claude, books: [], scopes: ["rating:read"], expires_at: clock + DAY, now: clock, random, ownedBooks: ["book_north"], ...o }); return G.confirmGrant(gs, p.proposal_id, { user: "usr_a", now: clock, random }).token_for_oauth_layer; };
const pubTok = mk({});
const priv = await call(pubTok, "get_rating", { kind: "wallet", subject: S.wallet });
check("public-only grant: book rating → isError, masked as not_available for an external host, no value", priv.body.result.isError && priv.body.result.structuredContent.error.code === "not_available" && !JSON.stringify(priv.body).includes('"55"'), priv.body);
check("public-only grant still reads public ratings", (await call(pubTok, "get_rating", { kind: "asset", subject: S.asset })).body.result.structuredContent.rating.value === "68.25", null);
const scopeless = await call(pubTok, "stress_position", { position: S.position, shock_pct: "-15" });
check("missing tool scope → 403 insufficient_scope challenge, no payload", scopeless.status === 403 && /insufficient_scope/.test(scopeless.headers.get("www-authenticate")) && !JSON.stringify(scopeless.body).includes("1.0625"), scopeless);
check("tools/list hides tools the grant cannot call", (await rpc(pubTok, "tools/list", {})).body.result.tools.map((t) => t.name).join() === "get_rating", null);
check("unknown scope cannot be proposed", G.proposeGrant(gs, { tenant: tenants.get("ten_fixture_a"), user: "usr_a", host: claude, scopes: ["admin:write"], expires_at: clock + DAY, now: clock, random, ownedBooks: [] }).code === "invalid_scope", null);
const expTok = mk({ expires_at: clock + H });
clock += 2 * H;
const exp = await call(expTok, "get_rating", { kind: "asset", subject: S.asset });
check("expired grant → 401, no payload", exp.status === 401 && exp.body.error === "expired", exp.body);
clock -= 2 * H;
check("a made-up token → 401", (await call("mcp_" + "0".repeat(48), "get_rating", { kind: "asset", subject: S.asset })).status === 401, null);
const otherTenant = await call(mk({ books: [] }), "get_rating", { kind: "wallet", subject: S.otherTenantWallet });
check("tenant mismatch → masked not_available, no payload", otherTenant.body.result.isError && otherTenant.body.result.structuredContent.error.code === "not_available", otherTenant.body);
const ghostR = await call(mk({ books: [] }), "get_rating", { kind: "wallet", subject: "subj_" + "0".repeat(16) });
check("another tenant's subject and a nonexistent one answer byte-identically (no existence oracle)", JSON.stringify(ghostR.body.result) === JSON.stringify(otherTenant.body.result), { foreign: otherTenant.body.result, missing: ghostR.body.result });
check("the activity log keeps the real refusal code for the operator", gs.log.some((e) => e.tool === "get_rating" && e.outcome === "not_found"), gs.log.slice(-3));
check("a Workers AI, ledger, payment or billing dependency is refused at construction",
  ["AI", "ai", "inference", "ledger", "payments", "billing"].every((k) => { try { createMcpServer({ resource: "https://mcp.invalid/mcp", authorizationServers: [], [k]: {} }); return false; } catch (e) { return /refuses/.test(e.message); } }), null);
tenants.set("ten_fixture_a", { id: "ten_fixture_a", strict: true });
const strictNow = await call(pubTok, "get_rating", { kind: "asset", subject: S.asset });
check("a tenant that turns strict blocks an existing external grant at once", strictNow.status === 403 && strictNow.body.error === "strict_tenant_blocks_external_host", strictNow);
tenants.set("ten_fixture_a", { id: "ten_fixture_a", strict: false });
check("a foreign browser Origin is refused (DNS rebinding guard)", (await rpc(pubTok, "ping", {}, { headers: { origin: "https://evil.invalid" } })).status === 403, null);
check("JSON-RPC batch arrays are refused", (await (await server.fetch(new Request("https://mcp.invalid/mcp", { method: "POST", headers: { authorization: `Bearer ${pubTok}` }, body: "[]" }))).json()).error.code === -32600, null);
check("extra tool arguments are refused (no smuggled book or scope)", (await call(pubTok, "get_rating", { kind: "asset", subject: S.asset, books: ["book_south"] })).body.error.code === -32602, null);

console.log("a host request cannot change permissions or publications");
const before = JSON.stringify([...gs.grants.values()]);
const pubBefore = JSON.stringify(store.publication);
const attempts = [
  await rpc(pubTok, "grants/update", { books: ["book_north"] }),
  await call(pubTok, "set_permission", { book: "book_north" }),
  await call(pubTok, "publish_rating", { subject: S.asset }),
  await rpc(pubTok, "resources/write", { uri: "x" }),
];
check("write-shaped methods and tools are rejected", attempts.every((a) => a.body.error && [-32601, -32602].includes(a.body.error.code)), attempts.map((a) => a.body));
check("grants and publication state are unchanged", JSON.stringify([...gs.grants.values()]) === before && JSON.stringify(store.publication) === pubBefore, null);
check("no tool name suggests export, signing, lending, trading or writing", !TOOLS.some((t) => /export|sign|lend|trade|write|transfer|swap|set_|update|delete/.test(t.name)), TOOLS.map((t) => t.name));

console.log("default disclosure");
const everything = JSON.stringify([ask.body, rr.body, inspect.body, rep.body]);
check("no raw address, identity, private note or artifact leaves", !/0x[0-9a-f]{40}|usr_a|fixture advisor note|private note|north-q4\.pdf|pdf bytes|C-017|raw_upstream/.test(everything), null);
const top = (o) => Object.keys(o);
const allowed = (tool) => new Set(G.OUTGOING_FIELDS[tool].map((f) => f.split(/[.[ ]/)[0]));
check("every structured key is listed in the consent preview", [["stress_position", ask], ["get_rating", rr], ["get_evidence", inspect], ["get_report_status", rep]]
  .every(([t, r]) => top(r.body.result.structuredContent).every((k) => allowed(t).has(k))), null);
const logText = JSON.stringify(gs.log);
check("the activity log has tool, outcome and opaque refs only (no token, no subject id, no values)", gs.log.some((l) => l.tool === "stress_position" && l.outcome === "ok" && /^ref_/.test(l.ref)) && !logText.includes(tok) && !logText.includes(S.position) && !logText.includes("1.0625"), gs.log.slice(-3));

console.log("activity log field count (S06-2)");
const okCalls = [["stress_position", ask], ["get_rating", rr], ["get_evidence", inspect], ["get_report_status", rep]];
const okLogs = gs.log.filter((l) => l.outcome === "ok" && l.tool);
check("every successful tool call logs how many fields left, equal to the structured keys returned",
  okCalls.every(([t, r]) => okLogs.some((l) => l.tool === t && l.fields === top(r.body.result.structuredContent).length && l.fields > 0)), okLogs.map((l) => [l.tool, l.fields]));
check("every refusal and non-tool entry logs 0 fields", gs.log.filter((l) => l.outcome !== "ok" || !l.tool).every((l) => l.fields === 0) && gs.log.some((l) => l.outcome !== "ok"), gs.log.filter((l) => l.outcome !== "ok").map((l) => [l.tool, l.outcome, l.fields]));
check("every entry carries an integer field count", gs.log.every((l) => Number.isInteger(l.fields) && l.fields >= 0), null);

console.log("activity retention: 90 days (S06-4)");
{
  const rs = G.emptyGrantStore();
  rs.grants.set("g_mine", { grant_id: "g_mine", user: "usr_a" });
  rs.grants.set("g_other", { grant_id: "g_other", user: "usr_b" });
  const t0 = T0;
  G.recordActivity(rs, { grant_id: "g_mine", tool: "get_rating", outcome: "ok", fields: 4 }, t0);
  G.recordActivity(rs, { grant_id: "g_other", tool: "get_rating", outcome: "ok", fields: 4 }, t0 + DAY);
  G.recordActivity(rs, { grant_id: "g_mine", tool: "get_evidence", outcome: "ok", fields: 9 }, t0 + 89 * DAY);
  check("the retention window is 90 days, the longest grant", G.ACTIVITY_RETENTION_MS === 90 * DAY && G.ACTIVITY_RETENTION_MS === G.MAX_GRANT_MS, G.ACTIVITY_RETENTION_MS);
  check("an entry younger than 90 days is kept", G.listActivity(rs, "usr_a", t0 + 90 * DAY - 1).length === 2, rs.log);
  check("an entry 90 days old is deleted, even with no new write", G.listActivity(rs, "usr_a", t0 + 90 * DAY).map((e) => e.tool).join() === "get_evidence" && rs.log.length === 2, rs.log);
  check("recording prunes too: a write at day 91 leaves only entries inside the window",
    (G.recordActivity(rs, { grant_id: "g_mine", tool: "get_rating", outcome: "denied_book" }, t0 + 91 * DAY), rs.log.map((e) => e.tool + "@" + e.at.slice(0, 10)).join()) === `get_evidence@${new Date(t0 + 89 * DAY).toISOString().slice(0, 10)},get_rating@${new Date(t0 + 91 * DAY).toISOString().slice(0, 10)}`, rs.log);
  check("listActivity shows only the user's own grants, newest first, with the field count", (() => { const l = G.listActivity(rs, "usr_a", t0 + 91 * DAY); return l.length === 2 && l[0].outcome === "denied_book" && l[0].fields === 0 && l[1].fields === 9 && l.every((e) => e.grant_id === "g_mine"); })(), G.listActivity(rs, "usr_a", t0 + 91 * DAY));
  check("pruneActivity returns how many entries it deleted and keeps the array in place", (() => { const ref = rs.log; const n = G.pruneActivity(rs, t0 + 200 * DAY); return n === 2 && rs.log === ref && ref.length === 0; })(), rs.log);
  const before = gs.log.length, saved = clock;
  clock = saved + 91 * DAY;
  await rpc(null, "initialize", {});
  check("the server prunes on write: after 91 days only the new entry remains", before > 1 && gs.log.length === 1 && gs.log[0].outcome === "invalid_token" && gs.log[0].fields === 0, { before, after: gs.log });
  clock = saved;
}

console.log("compatibility table");
const compat = readFileSync(new URL("../docs/api/v2/mcp.md", import.meta.url), "utf8");
check("ChatGPT, Claude and a generic client are listed", /ChatGPT/.test(compat) && /Claude/.test(compat) && /[Gg]eneric/.test(compat), null);
check("every compatibility row is marked unverified (nothing was run against a real host)", (compat.match(/^\| (ChatGPT|Claude|Generic)[^\n]*$/gm) || []).every((r) => /unverified/.test(r)) && (compat.match(/^\| (ChatGPT|Claude|Generic)/gm) || []).length >= 3, null);
check("the doc never asks for an API key in chat", !/paste (your|the) (api )?key/i.test(compat), null);

console.log("versioned MCP contract");
const { mcpSchema, SCHEMA_PATH } = await import("../scripts/mcp-schema.mjs");
const committed = JSON.parse(readFileSync(new URL("../" + SCHEMA_PATH, import.meta.url), "utf8"));
check("docs/api/v2/mcp-tools.schema.json matches the code (regenerate with node scripts/mcp-schema.mjs --write)", JSON.stringify(committed) === JSON.stringify(mcpSchema()), null);
const openapi = JSON.parse(readFileSync(new URL("../docs/api/v2/openapi.json", import.meta.url), "utf8"));
const operations = Object.values(openapi.paths).flatMap(Object.values);
const byName = new Map(committed.tools.map((tool) => [tool.name, tool]));
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
check("all three REST operations link to their read-only MCP contract", equal(operations.map((op) => op["x-mcp-tool"]),
  ["get_rating", "get_evidence", "stress_position"]), null);
for (const op of operations) {
  const schema = byName.get(op["x-mcp-tool"])?.inputSchema;
  const params = op.parameters?.map((p) => p.$ref ? openapi.components.parameters[p.$ref.split("/").at(-1)] : p);
  const restInput = params ? {
    required: params.filter((p) => p.required).map((p) => p.name),
    properties: Object.fromEntries(params.map((p) => [p.name, p.schema])),
  } : openapi.components.schemas.StressRequest;
  const shapes = (input) => Object.fromEntries(Object.entries(input.properties).map(([k, { description, ...s }]) => [k, s]));
  check(`${op.operationId}: REST and MCP agree on argument types and required fields`,
    schema && equal(restInput.required, schema.required) && equal(shapes(restInput), shapes(schema)), null);
}
check("every tool in the contract has a scope, a closed input schema, listed outgoing fields and a read-only annotation",
  committed.tools.length === 10 && committed.tools.every((t) => t.scope && t.inputSchema.additionalProperties === false && t.outgoing_fields?.length && t.annotations.readOnlyHint === true), committed.tools.map((t) => t.name));
check("the contract records the masked refusals and that paid inference is refused", committed.masked_refusals.answer === "not_available" && committed.masked_refusals.codes.includes("not_found") && /refuses/.test(committed.paid_inference), null);

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
