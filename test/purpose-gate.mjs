// The purpose policy on every outside channel (#745): REST key, AI tool, batch run, stored batch result.
// The same authorizations are asked about on each, through the real entry points. Synthetic only; no network.
import * as V from "../worker/lib/ratings-v2.js";
import * as B from "../worker/lib/distribution-batch.js";
import * as G from "../worker/lib/mcp-grants.js";
import * as P from "../worker/lib/purpose-policy.js";
import { purposeGate, KIND_PURPOSE, OP_ACTION, CHANNEL } from "../worker/lib/purpose-gate.js";
import { createMcpServer } from "../worker/mcp/server.js";
import { buildStore, quotaCounter, AUTH_A, T0 } from "./fixtures/distribution/store.mjs";
import { mcpEnv } from "./fixtures/portfolio/mcp-env.mjs";

let pass = 0, fail = 0;
const check = (n, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "  ✓" : "  ✗"} ${n}${ok ? "" : "  → " + JSON.stringify(d)}`); };
const H = 3600_000, DAY = 24 * H, now = T0 + 2 * H, iso = (t) => new Date(t).toISOString();
const WALLET = { subject_type: "wallet", subject_id: "0x" + "1".repeat(40) };
const BOOK = { subject_type: "portfolio", subject_id: "pfo_00000000000000000000000001" };
const ASSET = { subject_type: "asset", subject_id: "ast_00000000000000000000000001" };
const PROTOCOL = { subject_type: "protocol", subject_id: "prt_00000000000000000000000001" };
const HOST = "host_x", TENANT = AUTH_A.tenant;
const authorization = (o = {}) => ({ grant_id: "grt_gate", tenant: TENANT, subjects: [WALLET, BOOK], purpose: "customer_portfolio_analysis", recipient: TENANT,
  expires_at: iso(now + DAY), decision_maker: "synthetic:owner", basis: "synthetic:signed", role: "analyst", review: "synthetic:review", challenge_route: "chg_gate", ...o });
const both = (o = {}) => [authorization(o), authorization({ grant_id: "grt_host", recipient: HOST, ...o })];
const ROLES = { analyst: Object.values(OP_ACTION), auditor: ["read_chain_fact", "read_assessment"] };
let seq = 0;
const random = (n) => (++seq).toString(16).padStart(n * 2, "0").slice(-n * 2);

/** One store with the gate; `facts` is what is recorded now and can change between calls. */
function world(facts = {}, { environment = "sandbox" } = {}) {
  const f = buildStore({ environment }), { S, store } = f;
  const recorded = { grants: both(), links: {}, disputes: [], roleAllows: (role, action) => (ROLES[role] || []).includes(action), ...facts };
  const audits = [], quota = quotaCounter();
  const known = new Map([[S.asset, ASSET], [S.protocol, PROTOCOL], [S.wallet, WALLET], [S.position, WALLET], ["book_north", BOOK]]);
  store.purpose = purposeGate({ resolve: (ask) => known.get(ask.subject) ?? null, contextFor: () => recorded, record: (a) => audits.push(a) });
  if (environment === "production") store.rights = () => [];
  const auth = { ...AUTH_A, env: environment };
  const ctx = () => ({ auth, quota, now });
  const rest = async (path, body) => {
    const r = await V.routeV2(new Request(`https://fixture.invalid${path}`, body ? { method: "POST", body: JSON.stringify(body) } : {}), { store, ctxFor: ctx });
    return { status: r.status, body: await r.json() };
  };
  const gs = G.emptyGrantStore(), tenant = { id: TENANT, strict: false }, mcpQuota = quotaCounter();
  const server = createMcpServer({ resource: "https://mcp.invalid/mcp", authorizationServers: [], store, grants: gs, tenants: new Map([[TENANT, tenant]]), quota: mcpQuota, now: () => now, mayRead: () => true });
  const p = G.proposeGrant(gs, { tenant, user: "usr_a", host: { id: HOST, name: "Host X", external: true }, books: ["book_north"], ownedBooks: ["book_north"],
    scopes: ["rating:read", "evidence:read", "stress:run", "report:status"].filter((s) => Object.hasOwn(G.MCP_SCOPES, s)), expires_at: now + DAY, now, random });
  const token = G.confirmGrant(gs, p.proposal_id, { user: "usr_a", now, random }).token_for_oauth_layer;
  const tool = async (name, args) => {
    const r = await server.fetch(new Request("https://mcp.invalid/mcp", { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) }));
    const j = await r.json();
    return j.result?.structuredContent ?? j;
  };
  const bs = B.emptyBatchStore();
  const batch = (rows) => {
    const job = B.createBatch(bs, { tenant: TENANT, key_id: "k", env: environment, idempotency_key: `k-${++seq}`, rows, now }).job;
    const run = B.runBatch(bs, job.job_id, { ctx: ctx(), store });
    return { job, run, read: () => B.readResults(bs, job.job_id, { auth, store, now }).rows };
  };
  return { ...f, recorded, audits, quota, mcpQuota, rest, tool, batch, bs, token };
}
const used = (q) => [...q.used.values()].reduce((a, b) => a + b, 0);
const SECRET = /0x1{6}|grt_|chg_|pfo_|synthetic|analyst|auditor/;
/** The wallet rating asked for on the four channels: the refusal, or "served". */
async function everywhere(w) {
  const { S } = w, r = (await w.rest(`/v2/ratings/wallet/${S.wallet}`)), m = await w.tool("get_rating", { kind: "wallet", subject: S.wallet });
  const b = w.batch([{ kind: "wallet", subject: S.wallet }]), row = b.read()[0];
  return { rest: r.body.error?.code ?? "served", ai: m.error?.code ?? "served", batch: row.code ?? (row.result ? "served" : row.outcome), bodies: [r.body, m, row] };
}

console.log("one answer on every channel");
{
  const w = world(), out = await everywhere(w);
  check("with a recorded authorization the wallet rating is served on REST, AI tool and batch", ["rest", "ai", "batch"].every((k) => out[k] === "served"), out);
  check("each channel asked under its own name", JSON.stringify([...new Set(w.audits.map((a) => a.channel))].sort()) === JSON.stringify(["ai_tool", "partner_api", "report_job"]), w.audits);
  check("a batch is an export, a read is a read", w.audits.filter((a) => a.channel === "report_job").every((a) => a.action === "export_assessment") && w.audits.filter((a) => a.channel === "partner_api").every((a) => a.action === "read_assessment"), w.audits);
}
const DENY = {
  "nothing recorded": { facts: { grants: [] }, code: "no_authorization_decision" },
  "an incomplete record": { facts: { grants: both({ review: "" }) }, code: "no_authorization_decision" },
  "another customer's authorization": { facts: { grants: both({ tenant: "ten_other" }) }, code: "unapproved_reuse" },
  "an authorization for another wallet": { facts: { grants: both({ subjects: [{ ...WALLET, subject_id: "0x" + "2".repeat(40) }] }) }, code: "unapproved_reuse" },
  "an authorization for marketing": { facts: { grants: both({ purpose: "marketing" }) }, code: "no_authorization_decision" },
  "an ended authorization": { facts: { grants: both({ expires_at: iso(now) }) }, code: "authorization_expired" },
  "no role decision": { facts: { roleAllows: undefined }, code: "role_denied" },
  "a restricted wallet": { facts: { links: { [`wallet:${WALLET.subject_id}`]: [{ kind: "restriction", restricted: true }] } }, code: "restricted" },
  "a disputed label": { facts: { disputes: ["lbl_1"], label_id: "lbl_1" }, code: "suspended_by_dispute" },
};
for (const [name, { facts, code }] of Object.entries(DENY)) {
  const w = world(facts), out = await everywhere(w);
  check(`${name}: refused on all channels, for the policy's reason ${code}`, ["rest", "ai", "batch"].every((k) => out[k] === "purpose_denied") && out.bodies[0].error.reason === code && w.audits.length > 0 && w.audits.every((a) => a.code === code), [out, w.audits[0]]);
  check("…nothing is charged, and no answer or audit record names the wallet, book or authorization", used(w.quota) === 0 && used(w.mcpQuota) === 0 && !SECRET.test(JSON.stringify(out.bodies)) && w.audits.every((a) => !/0x|pfo_|ten_|host_|subj_/.test(JSON.stringify(a))), [used(w.quota), used(w.mcpQuota), out.bodies]);
}
{
  const w = world({ grants: [authorization()] }), out = await everywhere(w);
  check("an authorization for the customer's own key does not cover an AI host", out.rest === "served" && out.batch === "served" && out.ai === "purpose_denied", out);
}
{
  const w = world({ grants: both({ role: "auditor" }) }), out = await everywhere(w);
  check("a role that may read but not export: the read is served, the batch is refused", out.rest === "served" && out.ai === "served" && out.batch === "purpose_denied", out);
}

console.log("every operation asks");
{
  const w = world({ grants: [] }), { S, EX104 } = w;
  const pos = { position: S.position, shock_pct: "-15" };
  const r = [await w.rest(`/v2/ratings/position/${S.position}`), await w.rest(`/v2/evidence/${EX104}`), await w.rest("/v2/stress", pos)];
  check("REST rating, evidence and stress answer 403 purpose_denied", r.every((x) => x.status === 403 && x.body.error.code === "purpose_denied"), r);
  const names = [["get_rating", { kind: "position", subject: S.position }], ["get_evidence", { id: EX104 }], ["stress_position", pos], ["get_report_status", { report_id: "rpt_fixture_north_1" }]];
  const t = []; for (const [n, a] of names) t.push(await w.tool(n, a));
  check("so do the four AI tools", t.every((x) => x.error?.code === "purpose_denied"), t);
  check("a public asset and protocol rating needs no authorization", (await w.rest(`/v2/ratings/asset/${S.asset}`)).status === 200 && (await w.rest(`/v2/ratings/protocol/${S.protocol}`)).status === 200
    && w.batch([{ kind: "asset", subject: S.asset }]).read()[0].result.rating.value === "68.25", null);
  const d = world({ disputes: ["lbl_1"], label_id: "lbl_1" });
  check("a dispute suspends the assessment and leaves the chain fact readable", (await d.rest(`/v2/ratings/position/${d.S.position}`)).body.error?.reason === "suspended_by_dispute" && (await d.rest(`/v2/evidence/${d.EX104}`)).status === 200, null);
}
{
  const w = world({ grants: [] }), { S } = w;
  const foreign = await w.rest(`/v2/ratings/wallet/${S.otherTenantWallet}`), absent = await w.rest("/v2/ratings/wallet/subj_ffffffffffffffff"), other = await w.rest(`/v2/ratings/position/${S.otherBookPosition}`);
  check("another customer's wallet still looks like one that does not exist, and the policy is not asked", foreign.status === 404 && JSON.stringify(foreign) === JSON.stringify(absent) && other.body.error.code === "denied_book" && w.audits.length === 0, [foreign, absent, other, w.audits]);
}

console.log("no request can choose its purpose, action or channel");
{
  const seen = [], w = world(), real = w.store.purpose;
  w.store.purpose = (ask) => { seen.push(ask); return real(ask); };
  const q = await w.rest(`/v2/ratings/wallet/${w.S.wallet}?purpose=protocol_monitoring`), a = await w.tool("get_rating", { kind: "wallet", subject: w.S.wallet, purpose: "protocol_monitoring" });
  check("a purpose sent by the caller is refused as an unknown parameter", q.body.error.code === "invalid_query" && a.error?.code === -32602 && seen.length === 0, [q, a]);
  await w.rest(`/v2/ratings/wallet/${w.S.wallet}`);
  check("the tenant, book and time come from the server", JSON.stringify(seen[0]) === JSON.stringify({ subject: w.S.wallet, kind: "wallet", book: "book_north", op: "rating", tenant: TENANT, channel: "rest", recipient: null, at: iso(now) }), seen[0]);
  check("no enabled mapping leads to a disabled purpose or an unknown action", Object.values(KIND_PURPOSE).every((p) => P.PURPOSES[p].enabled) && Object.values(OP_ACTION).every((x) => Object.hasOwn(P.ACTIONS, x)) && Object.values(CHANNEL).every((c) => P.CHANNELS.includes(c)), null);
  const ask = { subject: w.S.wallet, kind: "wallet", book: "book_north", op: "rating", tenant: TENANT, channel: "rest", recipient: null, at: iso(now) };
  const odd = [["kind", "constructor", "unknown_purpose"], ["op", "__proto__", "unknown_action"], ["channel", "toString", "unknown_channel"], ["subject", "subj_unknown", "invalid_subject"]];
  check("an unknown kind, operation, channel or subject is a denial", odd.every(([k, v, code]) => real({ ...ask, [k]: v }).code === code), odd.map(([k, v]) => real({ ...ask, [k]: v }).code));
}

console.log("an outage or a missing policy is never a yes");
{
  const broken = { throws: () => { throw new Error("down"); }, "returns nothing": () => undefined, "returns a promise": async () => ({ allowed: true }), "returns a truthy word": () => ({ allowed: "yes" }), "denies without a code": () => ({ allowed: false }) };
  for (const [name, policy] of Object.entries(broken)) {
    const w = world(); w.store.purpose = policy;
    const r = await w.rest(`/v2/ratings/wallet/${w.S.wallet}`), m = await w.tool("get_rating", { kind: "wallet", subject: w.S.wallet }), b = w.batch([{ kind: "wallet", subject: w.S.wallet }]);
    check(`a policy that ${name}: 503, the batch pauses, nothing charged`, r.status === 503 && r.body.error.code === "purpose_unavailable" && m.error?.code === "purpose_unavailable" && b.run.paused === "purpose_unavailable" && b.run.job.cursor === 0 && used(w.quota) === 0, [r, m, b.run]);
  }
  const lost = world(); lost.store.purpose = purposeGate({ resolve: () => WALLET, contextFor: () => lost.recorded, record: () => { throw new Error("audit store down"); } });
  check("a decision that cannot be recorded is not used", (await lost.rest(`/v2/ratings/wallet/${lost.S.wallet}`)).body.error.code === "purpose_unavailable", null);
  const prod = world({}, { environment: "production" });
  check("production serves customer data with a policy", (await prod.rest(`/v2/ratings/wallet/${prod.S.wallet}`)).status === 200, null);
  delete prod.store.purpose;
  const none = [await prod.rest(`/v2/ratings/wallet/${prod.S.wallet}`), await prod.rest(`/v2/evidence/${prod.EX104}`), await prod.rest("/v2/stress", { position: prod.S.position, shock_pct: "-15" })];
  check("production without a policy refuses customer data and still serves public ratings", none.every((r) => r.body.error?.code === "purpose_unavailable") && (await prod.rest(`/v2/ratings/asset/${prod.S.asset}`)).status === 200, none);
  check("a gate without its two sources cannot be built", [{}, { resolve: () => null }, { contextFor: () => ({}) }].every((d) => { try { purposeGate(d); return false; } catch { return true; } }), null);
}

console.log("a stored batch result follows today's decision");
{
  const w = world(), b = w.batch([{ kind: "wallet", subject: w.S.wallet }, { kind: "asset", subject: w.S.asset }]);
  check("both rows are served first", b.read().every((r) => r.result), b.read());
  w.recorded.grants = both({ expires_at: iso(now) });
  const [wallet, asset] = b.read();
  check("when the authorization ends, the stored wallet row closes and the public row stays", wallet.outcome === "denied" && wallet.code === "purpose_denied" && wallet.result === undefined && asset.result.rating.value === "68.25", [wallet, asset]);
  w.recorded.grants = both(); w.recorded.disputes = ["lbl_1"]; w.recorded.label_id = "lbl_1";
  check("a later dispute closes it too, and settling the dispute opens it unchanged", b.read()[0].code === "purpose_denied" && (w.recorded.disputes = [], b.read()[0].result?.rating.value === "55"), b.read()[0]);
}

console.log("AI portfolio tools");
{
  const env = mcpEnv(), g = env.grant({ host: { id: HOST, name: "Host X", external: true } });
  const call = async (name, args = {}) => (await (await env.server.fetch(new Request("https://mcp.invalid/mcp", { method: "POST", headers: { authorization: `Bearer ${g.token_for_oauth_layer}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) }))).json()).result?.structuredContent;
  const allow = () => ({ allowed: true }), deny = () => ({ allowed: false, code: "no_authorization_decision" }), charged = () => env.dataQuota.used.get(g.grant_id) ?? 0;
  env.ratingStore.purpose = allow;
  const open = await call("list_portfolios"), before = charged();
  check("an allowed book is listed", open.items?.length === 1, open);
  env.ratingStore.purpose = deny;
  const shut = await call("list_portfolios"), one = await call("get_portfolio_snapshot", { book: "book_north" });
  check("a refused book is an error, never an empty list, and nothing is charged", [shut, one].every((r) => r?.error?.code === "purpose_denied" && r.items === undefined) && charged() === before, [shut, one]);
  env.ratingStore.purpose = () => { throw new Error("down"); };
  const out = await call("list_portfolios");
  check("an outage says so; it never looks like an empty list", out.error?.code === "purpose_unavailable" && out.items === undefined, out);
  let n = 0; env.ratingStore.purpose = () => (++n === 1 ? allow() : deny());
  const race = await call("list_portfolios");
  check("an authorization withdrawn while the call is counted is seen by the second check", race.error?.code === "purpose_denied" && race.items === undefined && n === 2, [race, n]);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
