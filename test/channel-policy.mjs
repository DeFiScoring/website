// One policy on every channel: REST, MCP, batch, embed and offline file (#797–#800, #870, #872).
// Each section is a defect that was reproduced on main before it was fixed. Synthetic only; no network.
import * as V from "../worker/lib/ratings-v2.js";
import * as K from "../worker/lib/dev-keys.js";
import * as G from "../worker/lib/mcp-grants.js";
import * as B from "../worker/lib/distribution-batch.js";
import * as E from "../worker/lib/distribution-events.js";
import * as C from "../worker/lib/rating-card.js";
import { createMcpServer } from "../worker/mcp/server.js";
import { buildStore, quotaCounter, AUTH_A, T0 } from "./fixtures/distribution/store.mjs";
import { mcpEnv } from "./fixtures/portfolio/mcp-env.mjs";
import { offlineExportFixture } from "./fixtures/portfolio/offline-export.mjs";

let pass = 0, fail = 0;
const check = (n, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "  ✓" : "  ✗"} ${n}${ok ? "" : "  → " + JSON.stringify(d)}`); };
const H = 3600_000, DAY = 24 * H, now = T0 + 2 * H;
let seq = 0;
const random = (n) => (++seq).toString(16).padStart(n * 2, "0").slice(-n * 2);
const ctx = (o = {}) => ({ auth: AUTH_A, quota: quotaCounter(), now, ...o });
const rest = async (store, path, { body, auth = AUTH_A } = {}) => {
  const r = await V.routeV2(new Request(`https://fixture.invalid${path}`, body ? { method: "POST", body: JSON.stringify(body) } : {}), { store, ctxFor: () => ctx({ auth }) });
  return { status: r.status, body: await r.json() };
};
const tenant = { id: AUTH_A.tenant, strict: false };
function host(store, extra = {}) {
  const gs = G.emptyGrantStore();
  const deps = { resource: "https://mcp.invalid/mcp", authorizationServers: [], store, grants: gs, tenants: new Map([[tenant.id, tenant]]), quota: quotaCounter(), now: () => now, mayRead: () => true, ...extra };
  const server = createMcpServer(deps);
  const p = G.proposeGrant(gs, { tenant, user: "usr_a", host: { id: "host_x", name: "Host X" }, books: ["book_north"], ownedBooks: ["book_north"],
    scopes: ["rating:read", "evidence:read", "stress:run"], expires_at: now + DAY, now, random });
  const g = G.confirmGrant(gs, p.proposal_id, { user: "usr_a", now, random });
  const post = async (body) => {
    const r = await server.fetch(new Request("https://mcp.invalid/mcp", { method: "POST", headers: { authorization: `Bearer ${g.token_for_oauth_layer}` }, body: JSON.stringify(body) }));
    return { status: r.status, body: await r.json() };
  };
  return { gs, g, deps, post, call: async (name, args) => (await post({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })).body.result?.structuredContent };
}

console.log("data rights are the same on every channel");
{
  const { S, EX104, store } = buildStore();
  const asked = [];
  store.rights = (q) => { asked.push(q); return ["source", "components.liquidity", "inputs.debt_usd"]; };
  const h = host(store);
  const r = (await rest(store, `/v2/ratings/asset/${S.asset}`)).body, m = await h.call("get_rating", { kind: "asset", subject: S.asset });
  const liquidity = (b) => b.components.find((c) => c.name === "liquidity");
  check("a licensed component and source are null with reason licence on REST and on MCP", [r, m].every((b) => liquidity(b).value === null && liquidity(b).reason === "licence" && b.source === null && b.source_reason === "licence"), m);
  check("the two bodies are identical, digest included", JSON.stringify(r) === JSON.stringify(m), null);
  const er = (await rest(store, `/v2/evidence/${EX104}`)).body, em = await h.call("get_evidence", { id: EX104 });
  check("the evidence record does not give the withheld input away", [er, em].every((b) => b.inputs.find((i) => i.name === "debt_usd").value === null && b.inputs.find((i) => i.name === "debt_usd").reason === "licence"
    && b.inputs.find((i) => i.name === "collateral_usd").value === "12500"), em);
  const sr = (await rest(store, "/v2/stress", { body: { position: S.position, shock_pct: "-15" } })).body, sm = await h.call("stress_position", { position: S.position, shock_pct: "-15" });
  check("a stress result computed from a withheld input is withheld too, and parity gives no number", [sr, sm].every((b) => b.health_factor.value === null && b.health_factor.value_reason === "licence" && b.baseline.value === null
    && b.inputs.debt_usd === null && b.parity.report_value === null), sr);
  const pr = (await rest(store, `/v2/ratings/position/${S.position}`)).body;
  check("no body carries the evidence digest, which would confirm a guess at the hidden input", [er, em].every((b) => b.digest === null) && [sr, sm, pr].every((b) => b.evidence.id === EX104 && b.evidence.digest === null)
    && ![er, em, sr, sm, pr].some((b) => JSON.stringify(b).includes(store.evidence.get(EX104).digest)), [er.digest, sr.evidence, pr.evidence]);
  check("the policy is told the channel, and which host will receive the data", asked.some((q) => q.channel === "rest" && q.recipient === null) && asked.some((q) => q.channel === "mcp" && q.recipient === "host_x"), asked);
  const stricter = host(store, { rights: () => ["rating.value"] });
  const only = await stricter.call("get_rating", { kind: "asset", subject: S.asset });
  check("a host-only rule can withhold more: the rating itself becomes null and withheld", only.rating.value === null && only.rating.value_reason === "licence" && only.status === "withheld", only);
  check("…and it never restores what the shared policy withholds", liquidity(only).value === null, only);
  check("a rated component's name also covers the evidence input of the same name", (() => {
    const s = buildStore().store; s.rights = () => ["components.debt_usd"];
    return V.getEvidence(ctx(), s, { id: EX104 }).body.inputs.find((i) => i.name === "debt_usd").value === null;
  })(), null);
  for (const [name, policy] of Object.entries({ throws: () => { throw new Error("policy store down"); }, "returns nothing": () => undefined, "names an unknown field": () => ["component.liquidity"] })) {
    const s = buildStore().store; s.rights = policy;
    const a = await rest(s, `/v2/ratings/asset/${S.asset}`), b = await host(s).call("get_rating", { kind: "asset", subject: S.asset });
    const c = V.getEvidence(ctx(), s, { id: EX104 }), d = V.postStress(ctx(), s, { position: S.position, shock_pct: "-15" });
    check(`a rights policy that ${name} refuses the read on every operation`, a.status === 503 && a.body.error.code === "rights_unavailable" && b.error.code === "rights_unavailable" && c.code === "rights_unavailable" && d.code === "rights_unavailable", [a, b]);
  }
}
{
  const { S, EX104, store } = buildStore({ environment: "production" });
  store.purpose = () => ({ allowed: true });   // rights are under test here; purpose-gate.mjs covers a missing purpose policy
  const prod = { ...AUTH_A, env: "production" }, live = (o = {}) => ({ ...ctx(), auth: prod, ...o });
  const reads = (o) => [V.getRating(live(o), store, { kind: "asset", subject: S.asset }), V.getEvidence(live(o), store, { id: EX104 }), V.postStress(live(o), store, { position: S.position, shock_pct: "-15" })];
  check("a production store with no rights policy serves nothing", reads().every((r) => r.code === "rights_unavailable" && r.body === undefined), reads().map((r) => r.code ?? "served"));
  check("…and a caller's own rule does not stand in for it", reads({ rights: () => [] }).every((r) => r.code === "rights_unavailable"), null);
  const bs = B.emptyBatchStore();
  const job = B.createBatch(bs, { tenant: AUTH_A.tenant, key_id: "k", env: "production", idempotency_key: "p-1", rows: [{ kind: "asset", subject: S.asset }], now }).job;
  const ran = B.runBatch(bs, job.job_id, { ctx: live(), store });
  check("…a production batch pauses instead of filling its rows", ran.paused === "rights_unavailable" && ran.job.cursor === 0, ran);
  store.rights = () => [];
  check("…and with a policy the same reads are served", reads().every((r) => r.ok), reads().map((r) => r.code ?? "served"));
}

console.log("stored batch results follow current rights and corrections");
{
  const { S, store } = buildStore();
  const bs = B.emptyBatchStore();
  const job = B.createBatch(bs, { tenant: AUTH_A.tenant, key_id: "k", idempotency_key: "i-1", rows: [{ kind: "asset", subject: S.asset }], now }).job;
  B.runBatch(bs, job.job_id, { ctx: ctx(), store });
  const read = (o = {}) => B.readResults(bs, job.job_id, { auth: AUTH_A, store, now, ...o }).rows[0];
  const first = read();
  check("a fresh row is marked current and keeps its sealed digest", first.correction.status === "current" && first.result.components[0].value === "66.5" && first.result.digest === V.getRating(ctx(), store, { kind: "asset", subject: S.asset, as_of: job.as_of }).body.digest, first);
  const posJob = B.createBatch(bs, { tenant: AUTH_A.tenant, key_id: "k", idempotency_key: "i-2", rows: [{ kind: "position", subject: S.position }], now }).job;
  B.runBatch(bs, posJob.job_id, { ctx: ctx(), store });
  const position = () => B.readResults(bs, posJob.job_id, { auth: AUTH_A, store, now }).rows[0];
  const digest = position().evidence?.digest;
  store.rights = () => ["inputs.debt_usd"];
  check("a batch row drops the evidence digest once an input is withheld", digest?.startsWith("sha256:") && position().evidence.digest === null && !JSON.stringify(position()).includes(digest), position());
  store.rights = () => ["components.liquidity"];
  const later = read();
  check("a field whose rights end after the run is blanked, and the body is sealed again", later.result.components[0].value === null && later.result.components[0].reason === "licence" && later.result.digest !== first.result.digest, later);
  store.rights = () => { throw new Error("down"); };
  check("rights that cannot be resolved give no result", read().outcome === "denied" && read().result === undefined, read());
  delete store.rights;
  check("the stored evidence version itself did not change", JSON.stringify(read()) === JSON.stringify(first), null);
  const revs = store.ratings.get(S.asset), last = revs.at(-1);
  Object.assign(last, { superseded_at: now + 1, superseded_by: "rev-a-3" });
  check("a withdrawn revision says withdrawn", read({ now: now + 2 }).correction.status === "withdrawn", read({ now: now + 2 }).correction);
  revs.push({ ...last, revision: "rev-a-3", superseded_at: null, superseded_by: null, published_at: now + 1 });
  check("a corrected revision names its successor", JSON.stringify(read({ now: now + 2 }).correction) === JSON.stringify({ status: "superseded", superseded_by: "rev-a-3" }), read({ now: now + 2 }).correction);
  const prod = B.createBatch(bs, { tenant: AUTH_A.tenant, key_id: "k", env: "production", idempotency_key: "i-2", rows: [{ kind: "asset", subject: S.asset }], now }).job;
  check("a sandbox caller cannot cancel the tenant's production batch", B.cancelBatch(bs, prod.job_id, { tenant: AUTH_A.tenant, env: "sandbox" }).code === "wrong_environment"
    && B.cancelBatch(bs, prod.job_id, { tenant: AUTH_A.tenant }).code === "wrong_environment" && B.cancelBatch(bs, prod.job_id, { tenant: AUTH_A.tenant, env: "production" }).ok, null);
}

console.log("embeds follow status, withdrawal and events still on their way");
{
  const { S, store } = buildStore();
  const live = V.getRating(ctx(), store, { kind: "asset", subject: S.asset }).body;
  const run = (...events) => {
    const st = E.emptyReceiver();
    for (const [type, s, prev, o] of events) {
      const body = JSON.stringify(E.makeEvent({ type, subject: S.asset, seq: s, prev_seq: prev, revision: live.revision.id, at: now, ...o }));
      E.receive(st, { header: E.sign("fixture", body, now), body, secret: "fixture", now });
    }
    return C.renderCard(live, { now, max_age_ms: 30 * DAY, rights: { display: true }, events: E.subjectState(st, S.asset) });
  };
  const hidden = (card) => card.state === "withheld" && !card.html.includes("68.25") && !card.sr_text.includes("68.25");
  check("control: an approved status keeps the card live", run(["rating.status", 1, null, { status: "approved" }]).state === "live", null);
  check("a status other than approved withholds the card, in the page and to a screen reader", hidden(run(["rating.status", 1, null, { status: "withheld" }])), null);
  const w = run(["rating.withdrawn", 1, null], ["rating.status", 2, 1, { status: "approved" }]);
  check("a later status event does not undo a withdrawal", hidden(w) && w.reason === "withdrawn", w.reason);
  const p = run(["rating.status", 1, null, { status: "approved" }], ["rating.withdrawn", 3, 2]);
  check("a withdrawal waiting for its predecessor already withholds the card", hidden(p) && p.reason === "pending_update", p.reason);
  check("…also when it is the first event seen", hidden(run(["rating.withdrawn", 2, 1])), null);
  check("a correction ends the withdrawal, but only for the new revision", run(["rating.withdrawn", 1, null], ["rating.corrected", 2, 1, { revision: "rev-a-3" }]).reason === "corrected"
    && run(["rating.withdrawn", 1, null], ["rating.corrected", 2, 1]).state === "live", null);
}

console.log("no existence oracle");
{
  const { S, store } = buildStore();
  const auth = { ...AUTH_A, scopes: ["evidence:read"] };
  const foreign = await rest(store, `/v2/ratings/wallet/${S.otherTenantWallet}`, { auth }), none = await rest(store, "/v2/ratings/wallet/subj_0000000000000000", { auth });
  check("without the scope, another tenant's subject answers exactly like one that does not exist", foreign.status === 404 && JSON.stringify(foreign) === JSON.stringify(none), foreign);
  check("the caller's own subject still says which scope is missing", (await rest(store, `/v2/ratings/wallet/${S.wallet}`, { auth })).body.error.code === "missing_scope", null);
}

console.log("malformed requests");
{
  const { S, EX104, store } = buildStore();
  const code = async (p, o) => { const r = await rest(store, p, o); return `${r.status} ${r.body.error?.code}`; };
  const base = `/v2/ratings/asset/${S.asset}`, t = "2026-12-14T06:00:00Z";
  check("a misspelled as_of is refused instead of answered with today's rating", await code(`${base}?asof=${t}`) === "422 invalid_query", null);
  check("a repeated as_of is refused", await code(`${base}?as_of=${t}&as_of=${t}`) === "422 invalid_query", null);
  check("evidence and stress take no query", await code(`/v2/evidence/${EX104}?as_of=${t}`) === "422 invalid_query" && await code("/v2/stress?as_of=x", { body: { position: S.position, shock_pct: "-15" } }) === "422 invalid_query", null);
  check("a caller without a key learns nothing about the query rules", await code(`${base}?asof=${t}`, { auth: null }) === "401 unauthenticated", null);
  check("a well-formed historical read still works", (await rest(store, `${base}?as_of=${t}`)).body.revision.id === "rev-a-1", null);
}

console.log("keys: quota, expiry and restore");
{
  const pepper = "fixture-pepper", o = { now, random, pepper, actor: "usr_dev", isKeyAdmin: () => true };
  const ks = K.emptyKeyStore();
  const issue = (over = {}) => K.confirmKey(ks, K.draftKey(ks, { tenant: AUTH_A.tenant, env: "sandbox", scopes: ["ratings:read"], books: [], label: "k", created_by: "usr_dev", expires_at: now + DAY, ...over }, o).draft_id, o);
  const used = new Map();
  const counter = { increment: (k, d) => { used.set(k + d, (used.get(k + d) || 0) + 1); return used.get(k + d); }, read: (k, d) => used.get(k + d) ?? null };
  const auth = (st, raw, at = now) => K.authenticate(st, raw, { now: at, pepper, isActiveMember: () => true });
  const use = (raw) => V.chargeQuota({ auth: auth(ks, raw).auth, quota: K.quotaFor(counter, { limitPerDay: 2 }), now }, "rating").code ?? "ok";
  const a = issue(), other = issue();
  use(a.raw);
  const b = K.rotateKey(ks, a.key.key_id, { ...o, overlap_ms: H });
  check("rotation does not hand out a new daily allowance", use(b.raw) === "ok" && use(b.raw) === "quota_exhausted" && use(a.raw) === "quota_exhausted", null);
  check("another key of the same customer brings no allowance of its own (#798)", use(other.raw) === "quota_exhausted" && use(issue().raw) === "quota_exhausted", null);
  check("another customer has its own", use(issue({ tenant: "ten_fixture_b" }).raw) === "ok", null);
  check("the usage chart shows the customer's calls, whichever key made them", b.key.quota_id === other.key.quota_id && K.usageSeries(counter, b.key.quota_id, ["2026-12-15"])[0].requests === 6, K.usageSeries(counter, b.key.quota_id, ["2026-12-15"]));
  {
    const quota = K.quotaFor(counter, { limitPerDay: 2 }), spend = (over) => V.chargeQuota({ auth: { tenant: AUTH_A.tenant, key_id: "k", env: "sandbox", ...over }, quota, now }, "rating").code ?? "ok";
    check("test traffic does not use up the production allowance", spend({ env: "production" }) === "ok" && spend({}) === "quota_exhausted", null);
    check("a value on the authority cannot name another count", spend({ quota_id: "customer:sandbox:ten_new" }) === "quota_exhausted", null);
    check("without a customer or a known environment the request is refused, not counted under a shared name",
      [{ tenant: undefined }, { tenant: "" }, { tenant: 7 }, { env: "staging" }].every((o) => spend(o) === "quota_unavailable"), null);
    let threw = 0;
    for (const quota_id of [undefined, "", 7]) { try { quota.consume({ key_id: "k", quota_id, now }); } catch { threw++; } }
    check("the counter refuses a request that names nobody", threw === 3, threw);
    check("customers whose names contain the separator stay apart", V.customerQuotaId({ tenant: "production:x" }) !== V.customerQuotaId({ tenant: "x", env: "production" }), null);
  }
  check("a request cannot choose its own quota_id", issue({ quota_id: "key_someone_else" }).key.quota_id === V.customerQuotaId({ tenant: AUTH_A.tenant }), null);
  check("an expired key cannot be renewed by rotating it", K.rotateKey(ks, other.key.key_id, { ...o, now: now + 2 * DAY, overlap_ms: 0 }).code === "expired", null);

  const keep = issue(), revoked = issue(), rotated = issue();
  const backup = K.snapshotKeys(ks);
  K.revokeKey(ks, revoked.key.key_id, o);
  K.rotateKey(ks, rotated.key.key_id, { ...o, overlap_ms: 0 });
  check("restoring keys without the revocation journal is refused", K.restoreKeys(backup, {}).code === "revocations_unavailable", null);
  const restored = K.restoreKeys(backup, { revocations: ks.revocations }).store;
  check("after a restore a revoked key stays revoked and a rotated key stays ended", auth(restored, revoked.raw).code === "revoked" && auth(restored, rotated.raw).code === "expired", null);
  check("the other key works again", auth(restored, keep.raw).ok, null);
  check("the backup holds no raw key", ![keep, revoked, rotated].some((k) => JSON.stringify(backup).includes(k.raw)), null);
}

console.log("grants: refused attempts are visible, tokens stay with their resource");
{
  const { S, store } = buildStore();
  const h = host(store);
  await h.call("get_rating", { kind: "asset", subject: "0x" + "11".repeat(20) });
  G.revokeGrant(h.gs, h.g.grant_id, { user: "usr_a", now });
  const r = await h.post({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const mine = G.listActivity(h.gs, "usr_a", now);
  check("the owner sees that a revoked host tried again, with 0 fields", mine[0].outcome === "revoked" && mine[0].host === "host_x" && mine[0].fields === 0, mine);
  check("…and sees malformed calls, without the arguments", mine.some((e) => e.outcome === "invalid_arguments") && !JSON.stringify(mine).includes("0x1111"), mine);
  check("the host is told only that the grant is revoked", r.status === 401 && JSON.stringify(r.body) === '{"error":"revoked"}', r);
  check("another user sees none of it", G.listActivity(h.gs, "usr_b", now).length === 0, null);
  let refused = null;
  try { createMcpServer({ ...h.deps, resource: "https://other.invalid/mcp" }); } catch (e) { refused = e.message; }
  check("a second MCP resource cannot use the same grants", /another MCP resource/.test(refused ?? ""), refused);
  const copy = G.restoreGrants(G.snapshotGrants(h.gs), { revocations: h.gs.revocations }).store;
  refused = null;
  try { createMcpServer({ ...h.deps, grants: copy, resource: "https://other.invalid/mcp" }); } catch (e) { refused = e.message; }
  check("…nor a restored copy of them", /another MCP resource/.test(refused ?? ""), refused);
}

console.log("portfolio book: a withdrawn source stops every channel");
{
  const env = mcpEnv();
  const g = env.grant({ host: { id: "host_x", name: "Host X" } });
  const snapshot = async () => {
    const r = await env.server.fetch(new Request("https://mcp.invalid/mcp", { method: "POST", headers: { authorization: `Bearer ${g.token_for_oauth_layer}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_portfolio_snapshot", arguments: { book: "book_north" } } }) }));
    return (await r.json()).result.structuredContent;
  };
  check("control: MCP and the offline export both serve the book", (await snapshot()).subtotal_usd === "18000.00" && offlineExportFixture().preview().ok, null);
  env.pstore.sharedSources.delete("src_price_fixture");
  const m = await snapshot(), f = offlineExportFixture({ scenario: "source_restricted" }).download();
  check("MCP withholds the aggregate and the offline export makes no file", m.status === "evidence_unavailable" && m.subtotal_usd === undefined && f.ok === false && f.code === "source_restricted" && !f.file, [m, f]);
}

const MIN = 60_000;
console.log("a withheld input cannot be read from another field");
{
  const { S, store } = buildStore();
  const position = () => V.getRating(ctx(), store, { kind: "position", subject: S.position }).body;
  check("control: the totals are served", position().assessed_denominator !== null, position());
  store.rights = () => ["source"];
  check("control: a withheld source alone leaves the totals", position().assessed_denominator !== null, position());
  store.rights = () => ["inputs.collateral_usd"];
  check("the totals made from a withheld input go with it", position().assessed_denominator === null, position().assessed_denominator);
  store.rights = () => ["inputs.liquidity"];
  const c = V.getRating(ctx(), store, { kind: "asset", subject: S.asset }).body.components.find((x) => x.name === "liquidity");
  check("an input that is also a component is withheld as both", c.value === null && c.reason === "licence", c);
}

console.log("an outage, a lost final block and the recipient count when a batch is read");
{
  const { S, store } = buildStore();
  const bs = B.emptyBatchStore();
  const job = B.createBatch(bs, { tenant: AUTH_A.tenant, key_id: "k", idempotency_key: "o-1", rows: [{ kind: "position", subject: S.position }], now }).job;
  B.runBatch(bs, job.job_id, { ctx: ctx({ recipient: "partner_x" }), store });
  const read = (o = {}) => B.readResults(bs, job.job_id, { auth: AUTH_A, store, now, ...o });
  check("control: the row is served", read().rows?.[0].outcome === "good" || read().rows?.[0].outcome === "partial", read());
  const later = read({ now: now + 3 * H });
  check("after 3 hours without a source check, stale and no rows", later.code === "stale" && later.retry_after_s === 60 && later.rows === undefined, later);
  const seen = [];
  store.rights = (q) => { seen.push(q.recipient); return q.recipient === "partner_x" ? ["rating.value"] : []; };
  check("the policy is asked about the recipient the job ran for", read().rows[0].result.rating.value === null && seen.every((r) => r === "partner_x"), seen);
  delete store.rights;
  const ev = store.evidence.get(read().rows[0].evidence.id);
  ev.final = false;
  check("evidence that is no longer final gives no result", read().rows[0].code === "not_final" && read().rows[0].result === undefined, read().rows[0]);
  Object.assign(ev, { final: true, book: "book_south" });
  check("evidence that moved to another book gives no result", read().rows[0].outcome === "denied" && read().rows[0].result === undefined, read().rows[0]);
  const two = B.createBatch(bs, { tenant: AUTH_A.tenant, key_id: "k", idempotency_key: "o-2", rows: [{ kind: "asset", subject: S.asset }, { kind: "asset", subject: S.asset }], now }).job;
  B.runBatch(bs, two.job_id, { ctx: ctx({ recipient: "partner_x" }), store, maxRows: 1 });
  check("one job cannot be finished for another recipient", B.runBatch(bs, two.job_id, { ctx: ctx({ recipient: "partner_y" }), store }).code === "recipient_mismatch", null);
}

console.log("the embed counts from the last source check, not from the read");
{
  const { S, store } = buildStore({ checkedAt: now - 14 * MIN });
  const state = (body, t) => C.cardState(body, { now: t, max_age_ms: 30 * DAY, rights: { display: true } });
  const body = V.getRating(ctx(), store, { kind: "asset", subject: S.asset }).body;
  check("the API says when the source was last checked", body.timing.checked_at === new Date(now - 14 * MIN).toISOString(), body.timing);
  check("control: live while the check is under 15 minutes old", state(body, now).state === "live", state(body, now));
  check("withheld 2 minutes later, when the API answers stale", state(body, now + 2 * MIN).reason === "source_stalled" && V.getRating(ctx({ now: now + 2 * MIN }), store, { kind: "asset", subject: S.asset }).code === "stale", state(body, now + 2 * MIN));
  const { checked_at: _gone, ...timing } = body.timing;
  check("a body without a check time is not shown", state({ ...body, timing }, now).reason === "source_stalled", null);
  Object.assign(store.ratings.get(S.asset).at(-1), { superseded_at: now - MIN, superseded_by: null });
  const old = V.getRating(ctx(), store, { kind: "asset", subject: S.asset, as_of: new Date(now - 2 * MIN).toISOString() }).body;
  check("a rating withdrawn without a successor is not shown", state(old, now).reason === "withdrawn", state(old, now));
}

console.log("MCP access ends with the person's access, and an outage is never called current");
{
  const env = mcpEnv();
  const g = env.grant({ host: { id: "host_x", name: "Host X" } });
  const mcp = async (name, args) => {
    const r = await env.server.fetch(new Request("https://mcp.invalid/mcp", { method: "POST", headers: { authorization: `Bearer ${g.token_for_oauth_layer}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) }));
    return { status: r.status, body: await r.json() };
  };
  const snapshot = async () => (await mcp("get_portfolio_snapshot", { book: "book_north" })).body.result?.structuredContent;
  env.clock += H;
  const out = await snapshot();
  check("an hour without a source check gives stale_evidence, no figure and no 'current'", out.status === "stale_evidence" && !JSON.stringify(out).includes("18000") && out.correction === undefined, out);
  const list = (await mcp("list_portfolios", {})).body.result.structuredContent;
  check("…and the list says stale too", list.items.every((i) => i.status === "stale_evidence"), list.items);
  env.confirm();
  check("control: the figure is back once the source is confirmed", (await snapshot()).subtotal_usd === "18000.00", null);
  env.pstore.accountKinds.get("ten_fixture_a").delete("usr_a");
  const lost = await mcp("get_portfolio_snapshot", { book: "book_north" });
  check("someone removed from the account loses the connection", lost.status === 401 && lost.body.error === "permission_lost", lost);
}
{
  const { S, store } = buildStore();
  let answer = () => true;
  const h = host(store, { mayRead: (q) => answer(q) });
  const wallet = () => h.call("get_rating", { kind: "wallet", subject: S.wallet });
  check("control: the book rating is served", (await wallet())?.rating?.value != null, await wallet());
  answer = ({ book }) => book !== "book_north";
  check("a rating tool stops when the person leaves the book", (await wallet()).error !== undefined, await wallet());
  check("…while a public rating still works", (await h.call("get_rating", { kind: "asset", subject: S.asset })).rating.value !== null, null);
  for (const [name, f] of [["a failing check", () => { throw new Error("down"); }], ["a rejected check", async () => { throw new Error("down"); }], ["an answer that is not true", () => ({})], ["a promise of false", async () => false]]) {
    answer = f;
    check(`${name} refuses the whole connection`, (await h.post({ jsonrpc: "2.0", id: 1, method: "tools/list" })).status === 401, null);
  }
  let refused = false;
  try { createMcpServer({ ...h.deps, mayRead: undefined }); } catch { refused = true; }
  check("a server without a membership check does not start", refused, null);
}

console.log("missing answers refuse");
{
  const { S, EX104, store } = buildStore();
  const ks = K.emptyKeyStore();
  let n = 0;
  const rnd = (b) => (++n).toString(16).padStart(b * 2, "0").slice(-b * 2);
  const d = K.draftKey(ks, { tenant: "ten_fixture_a", env: "sandbox", scopes: ["ratings:read"], books: [], tenantBooks: [], expires_at: now + DAY, label: "k", created_by: "usr_a" }, { now, random: rnd });
  const key = K.confirmKey(ks, d.draft_id, { now, random: rnd, pepper: "p", actor: "usr_a" });
  const auth = (isActiveMember) => K.authenticate(ks, key.raw, { now, pepper: "p", isActiveMember });
  check("control: an active member's key works", auth(() => true).ok === true, auth(() => true));
  check("an unawaited membership answer is not a yes", auth(async () => false).code === "permission_lost" && auth(() => 1).code === "permission_lost", null);
  let threw = 0;
  for (const limitPerDay of [undefined, NaN, "10", -1]) { try { K.quotaFor(quotaCounter(), { limitPerDay }); } catch { threw++; } }
  check("a quota without a whole limit is refused", threw === 4, threw);
  store.publication.checked_at = now + DAY;
  check("a source check dated in the future does not count", V.getRating(ctx(), store, { kind: "asset", subject: S.asset }).code === "stale", null);
  store.publication.checked_at = now;
  const prod = ctx({ auth: { ...AUTH_A, env: "production" } });
  check("the wrong environment learns nothing about which evidence exists",
    JSON.stringify(V.getEvidence(prod, store, { id: EX104 })) === JSON.stringify(V.getEvidence(prod, store, { id: "ev_ffffffffffffffff" })), null);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
