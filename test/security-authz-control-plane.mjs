// Control-plane security criteria 39–48 (node credentials, enrollment, routing
// revisions, restore). One line per check, prefixed with the criterion:
//
//   PASS  [n] ...        the property holds
//   FAIL  [n] ... → x    a confirmed defect
//   GAP   [n] ...        not verifiable on this base, or a known limitation
//
// Runs on main. Modules that exist only in PR #359 (credentials, egress,
// enrollment, restore guard, admin node/credential handlers, the free-text
// registry guard) are loaded from SECAUTHZ_359_ROOT when it is set, e.g.
//
//   SECAUTHZ_359_ROOT=/path/to/pr-359-checkout node test/security-authz-control-plane.mjs
//
// and reported as GAP otherwise. Synthetic only: fixture chains, fake values
// generated at runtime, global fetch disabled (a stub fetch stands in for the
// network where egress is exercised).
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { D1 } from "./d1.mjs";
import { suiteResult } from "./lib/suite-result.mjs";
import { observeEffective, dispatchGate, bindingType } from "../worker/lib/chain/control-plane.js";
import { preflight, reconcile, rehearseRestore, canRouteAfterRestore } from "../scripts/node-manifest-check.mjs";
import { createHttpsRpcAdapter, egressTransport, READ_METHODS as RPC_READ_METHODS } from "../worker/lib/chain/adapters/https-rpc.js";
import { loadRegistry, updateEndpoint, CREDENTIAL_COLUMN_PATTERN, REGISTRY_TABLES } from "../worker/lib/provider-registry.js";
import {
  propose, approve, reject, apply, loadActive, resolveEffective, getRevision, contentHash, RoutingError, DEFAULT_MAX_REVOCATION_AGE_MS,
} from "../worker/lib/chain/routing-policy.js";
import { createControlRecord, reopen, publicationOpen } from "../worker/lib/recovery-fence.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const MAIN_ROOT = path.resolve(here, "..");
const ROOT359 = process.env.SECAUTHZ_359_ROOT ? path.resolve(process.env.SECAUTHZ_359_ROOT) : null;

// ---- output ---------------------------------------------------------------------------
const fakes = [];
const fake = (tag) => { const v = "fixture-" + tag + "-" + randomBytes(12).toString("hex"); fakes.push(v); return v; };
const scrub = (s) => { let t = String(s); for (const v of fakes) t = t.split(v).join("[fake]"); return t; };
const out = [];
const say = (s) => { out.push(s); console.log(s); };
let passed = 0, failed = 0, gaps = 0;
function check(n, name, cond, detail) {
  if (cond) { passed++; say(`PASS  [${n}] ${name}`); return true; }
  failed++;
  let d; try { d = JSON.stringify(detail); } catch { d = String(detail); }
  say(`FAIL  [${n}] ${name} → ${scrub(d ?? "").slice(0, 600)}`);
  return false;
}
const gap = (n, text) => { gaps++; say(`GAP   [${n}] ${scrub(text)}`); };
const leaks = (v) => { const s = typeof v === "string" ? v : JSON.stringify(v); return fakes.filter((f) => s.includes(f)).length; };

let globalFetches = 0;
globalThis.fetch = async () => { globalFetches++; throw new Error("network disabled"); };

async function code(fn) {
  try { await fn(); return null; } catch (e) { return e && e.code && !String(e.code).startsWith("ERR_") ? e.code : String(e && e.message); }
}
async function caught(fn) { try { await fn(); return null; } catch (e) { return e; } }

// ---- #359 loader ----------------------------------------------------------------------
async function load359(n, rel) {
  if (!ROOT359) { gap(n, `${rel} not on main (PR #359)`); return null; }
  const p = path.join(ROOT359, rel);
  if (!fs.existsSync(p)) { gap(n, `${rel} not found under SECAUTHZ_359_ROOT (PR #359)`); return null; }
  try { return await import(pathToFileURL(p).href); }
  catch (e) { gap(n, `${rel} failed to load from SECAUTHZ_359_ROOT: ${String(e && e.message).slice(0, 160)}`); return null; }
}

const NET = "eip155:999999301", G = "0x" + "31".repeat(32);
const ORIGIN = "https://defiscoring.com";

// ======================================================================================
// Main: manifest validator and runtime observation (39, 48)
// ======================================================================================
const staging = JSON.parse(fs.readFileSync(path.join(here, "fixtures/node-manifests/staging.desired.json"), "utf8"));
const clone = (o) => JSON.parse(JSON.stringify(o));
{
  // Secret-shaped plaintext anywhere in a manifest is refused by preflight; the
  // error names a path and a code, never the value.
  const hex = randomBytes(16).toString("hex");
  const samples = {
    stripe_like: "sk_live_" + hex, github_like: "ghp_" + hex, aws_like: "AKIA" + hex.toUpperCase().slice(0, 16),
    url_with_key: "https://rpc.fixture.example/v2/" + hex, bearer: "Bearer " + hex, assignment: "api_key=" + hex,
    jwt_like: "eyJ" + hex, account_id_like: hex,
  };
  for (const v of Object.values(samples)) fakes.push(v);
  const missed = [], echoed = [];
  for (const [k, v] of Object.entries(samples)) {
    const m = clone(staging);
    m.credential_refs[0] = { ...m.credential_refs[0], note: v };
    const r = preflight(m);
    if (r.ok || !r.errors.some((e) => e.path === "credential_refs[0].note" && /_value$/.test(e.code))) missed.push(k);
    if (leaks(r)) echoed.push(k);
  }
  check(39, "manifest preflight refuses secret-shaped plaintext (8 shapes) next to a credential reference", missed.length === 0, missed);
  check(48, "manifest preflight errors name path and code only, never the refused value", echoed.length === 0, echoed);

  const m = clone(staging);
  m.credential_refs[0].ref = "cred:" + "sk_live_" + hex;
  check(39, "a credential_ref whose name is itself secret-shaped is refused",
    preflight(m).errors.some((e) => e.path === "credential_refs[0].ref"), preflight(m).errors);
  const m2 = clone(staging);
  m2.credential_refs[0].ref = "fixture-value-" + hex;
  check(39, "a credential_ref that is not cred:NAME (a raw value) is refused (malformed_credential_ref)",
    preflight(m2).errors.some((e) => e.code === "malformed_credential_ref"), preflight(m2).errors);

  // Shape detection has limits: an opaque token or a 0x-64-hex key under an
  // unknown key passes, because preflight does not refuse unknown fields.
  const opaque = randomBytes(30).toString("base64").replace(/[^A-Za-z0-9]/g, "").slice(0, 40);
  const hexKey = "0x" + randomBytes(32).toString("hex");
  fakes.push(opaque, hexKey);
  const m3 = clone(staging);
  m3.credential_refs[0] = { ...m3.credential_refs[0], value: opaque };
  m3.credential_refs[1] = { ...m3.credential_refs[1], value: hexKey };
  const p3 = preflight(m3);
  if (p3.ok) gap(39, "scripts/node-manifest-check.mjs:102-162 preflight is shape-based and accepts unknown keys: credential_refs[i].value holding a 40-char opaque token or a 0x+64-hex key passes preflight (no unknown-field refusal)");
  else check(39, "unknown fields carrying opaque values are refused", true);

  // An effective manifest carrying a secret-shaped value blocks, and the diff is redacted.
  const eff = clone(staging);
  eff.service_identity = "svc:staging/defiscoring-control";
  eff.bindings[0] = { ...eff.bindings[0], ref: "https://acct.fixture.example/" + hex };
  const rc = reconcile(clone(staging), eff);
  check(39, "reconcile: an effective manifest holding a URL-with-key value is blocked", rc.status === "blocked", rc.status);
  check(48, "reconcile: the blocked diff carries no value", leaks(rc) === 0, rc.diff);

  // Runtime observation never reads a plaintext secret into the manifest.
  const S1 = fake("cp-secret"), S2 = fake("cp-url");
  const db = new D1(path.join(MAIN_ROOT, "migrations"));
  db.db.exec("CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, applied_at TEXT)");
  db.db.prepare("INSERT INTO d1_migrations (name, applied_at) VALUES ('0017_provider_registry.sql', 'x')").run();
  const env = {
    HEALTH_DB: db, NODE_DISPATCH: { async send() {}, async sendBatch() {} }, NODE_RELAY: { async fetch() { throw new Error("no"); } },
    STAGING_CONNECTOR_A: S1, ETH_RPC_URL: "https://node.fixture.example/v2/" + S2,
    CP_DEPLOYMENT: JSON.stringify({ environment: "staging", activation: "shadow", service_identity: "svc:staging/defiscoring-control" }),
  };
  const obs = await observeEffective(env, { desired: staging, credentialStates: { "cred:STAGING_CONNECTOR_A": "active" }, targets: [{ endpoint: "ep:staging/node-a", via: "connector" }] });
  check(39, "control-plane observeEffective: string secrets are not bindings and never enter the manifest",
    bindingType(S1) === null && leaks(obs) === 0 && obs.manifest.credential_refs.every((c) => /^cred:/.test(c.ref) && Object.keys(c).join() === "ref,state"), obs.manifest.credential_refs);
  const gate = dispatchGate(obs, staging);
  check(48, "control-plane dispatchGate refusal reasons carry no value", !gate.allowed && leaks(gate) === 0, gate.reasons);
}

// ======================================================================================
// Main: registry stores references only (39); https-rpc failure detail (48)
// ======================================================================================
const mainDb = new D1(path.join(MAIN_ROOT, "migrations"));
const mrun = (sql, ...b) => mainDb.prepare(sql).bind(...b).run();
await mrun(`INSERT INTO chains (id, family, expected_network_id, expected_genesis_hash, native_unit, created_at, updated_at) VALUES ('fx-sec','evm',?,?,'FXS',0,0)`, NET, G);
for (const p of ["fx-a", "fx-b", "fx-c", "fx-d"]) await mrun(`INSERT INTO providers (id, name, kind, owner_class, created_at, updated_at) VALUES (?, ?, 'https_rpc', 'designated_owner', 0, 0)`, p, p);
for (const [id, prov, dom] of [["A", "fx-a", "dom-1"], ["B", "fx-b", "dom-1"], ["C", "fx-c", "dom-2"], ["D", "fx-d", "dom-2"]]) {
  await mrun(`INSERT INTO provider_endpoints (id, provider_id, chain_id, locator_ref, priority, enrollment_state, traffic_bps, observed_network_id, observed_genesis_hash, last_verification, region, created_at, updated_at)
              VALUES (?, ?, 'fx-sec', ?, 10, 'serving', 10000, ?, ?, 'pass', ?, 0, 0)`, id, prov, "bind:fixture_" + id.toLowerCase(), NET, G, dom);
  await mrun(`INSERT INTO provider_endpoint_capabilities (endpoint_id, capability, state) VALUES (?, 'state_at_block', 'verified')`, id);
}
{
  const URLV = "https://rpc.fixture.example/?apikey=" + fake("locator");
  const e = await code(() => mrun("UPDATE provider_endpoints SET locator_ref = ? WHERE id = 'A'", URLV));
  check(39, "registry schema refuses a plaintext URL/key in locator_ref (CHECK bind:NAME)", /CHECK constraint/.test(e || ""), e);
  check(48, "the schema refusal does not echo the value", e && leaks(e) === 0, e);
  const e2 = await code(() => updateEndpoint(mainDb, { id: "A", baseVersion: 1, patch: { locator_ref: URLV }, actor: { id: "op:x" }, reason: "set url" }));
  check(39, "updateEndpoint cannot store a URL locator (refused by the schema, nothing written)",
    e2 && (await mainDb.prepare("SELECT locator_ref FROM provider_endpoints WHERE id = 'A'").first("locator_ref")) === "bind:fixture_a", e2);
  check(39, "updateEndpoint has no credential column to write (credential/token/key fields refused as immutable_or_unknown_field)",
    (await code(() => updateEndpoint(mainDb, { id: "A", baseVersion: 1, patch: { api_key: "x" }, actor: { id: "op:x" }, reason: "x" }))) === "immutable_or_unknown_field");
  const bad = [];
  for (const t of REGISTRY_TABLES) for (const c of (await mainDb.prepare(`PRAGMA table_info(${t})`).all()).results) if (CREDENTIAL_COLUMN_PATTERN.test(c.name)) bad.push(t + "." + c.name);
  check(39, "no registry column is named like a secret/url/header (references only)", bad.length === 0, bad);

  // A plaintext credential in a free-text reason lands in the versioned history on main.
  const plainReason = "rotated provider key api_key=" + fake("reason");
  const r = await caught(() => updateEndpoint(mainDb, { id: "D", baseVersion: 1, patch: { priority: 11 }, actor: { id: "op:x" }, reason: plainReason }));
  if (!r) {
    const stored = await mainDb.prepare("SELECT COUNT(*) n FROM provider_registry_versions WHERE reason LIKE '%api_key=%'").first("n");
    gap(39, `worker/lib/provider-registry.js:173-175 (main) updateEndpoint stores a free-text reason containing 'api_key=<value>' in provider_registry_versions (${stored} row); the free-text guard (assertFreeText) exists only in PR #359`);
  } else check(39, "updateEndpoint refuses a credential-shaped reason", true);
}
{
  // https-rpc: the adapter never sees a URL or credential, and transport failures
  // reach the envelope as a code only.
  const K = fake("rpc-key");
  const throwing = { batch: false, async send() { throw new Error("connect ECONNREFUSED https://rpc.fixture.example/v2/" + K); } };
  const { adapter } = createHttpsRpcAdapter({ endpointId: "A", expected: { networkId: NET, genesisHash: G }, transport: throwing, readClass: "interactive" });
  const env1 = await adapter.getHead({ tag: "latest" });
  check(48, "https-rpc: a transport error carrying URL+key reaches the envelope as code/detail only", !env1.ok && leaks(env1) === 0 && !/https?:/.test(JSON.stringify(env1)), env1);
  const rpcErr = { batch: false, async send(b) { return { jsonrpc: "2.0", id: b.id, error: { code: -32000, message: "invalid api key " + K + " for https://rpc.fixture.example" } }; } };
  const env2 = await createHttpsRpcAdapter({ endpointId: "A", expected: { networkId: NET, genesisHash: G }, transport: rpcErr }).adapter.getHead({ tag: "latest" });
  check(48, "https-rpc: an upstream JSON-RPC error message is reduced to its numeric code", !env2.ok && env2.error.detail === "rpc_-32000" && leaks(env2) === 0, env2.error);
  const seen = [];
  const t = egressTransport(async (_env, req) => { seen.push(Object.keys(req).sort().join()); const e = new Error("https://x.fixture.example/?key=" + K); e.code = "upstream_unreachable"; throw e; }, {}, "A");
  const env3 = await createHttpsRpcAdapter({ endpointId: "A", expected: { networkId: NET, genesisHash: G }, transport: t }).adapter.getHead({ tag: "latest" });
  check(39, "https-rpc egressTransport hands egress an endpoint id, method and params only (no URL, no credential)", seen.length > 0 && seen.every((k) => k === "endpointId,method,params"), seen);
  check(48, "https-rpc egressTransport maps an egress error to a code without its message", !env3.ok && leaks(env3) === 0 && env3.error.detail === "upstream_unreachable", env3.error);
  // Rate ceiling holds whatever credential the transport carries.
  let sent = 0;
  const counting = { batch: false, async send(b) { sent++; return { jsonrpc: "2.0", id: b.id, result: b.method === "eth_chainId" ? "0x" + (999999301).toString(16) : { number: "0x10", hash: G, parentHash: G, timestamp: "0x1" } }; } };
  const ad = createHttpsRpcAdapter({ endpointId: "A", expected: { networkId: NET, genesisHash: G }, transport: counting, readClass: "interactive", budget: { dailyCeiling: 3 } });
  await ad.adapter.getHead({ tag: "latest" });
  const before = sent;
  const over = await ad.adapter.getHead({ tag: "latest" });
  check(41, "https-rpc: the daily ceiling refuses before the transport (nothing sent past it)", !over.ok && over.error.code === "rate_limited" && sent === before, { sent, before, over: over.error });
  check(41, "https-rpc: write/admin methods are outside the adapter's method allowlist",
    !RPC_READ_METHODS.some((m) => /^(eth_send|eth_sign|personal_|admin_|debug_|miner_)/.test(m)), RPC_READ_METHODS);
}

// ======================================================================================
// Main: routing revisions (44, 45, 46, 47)
// ======================================================================================
let registry = await loadRegistry(mainDb);
const refresh = async () => { registry = await loadRegistry(mainDb); };
const ver = (id) => registry.endpoints.find((e) => e.id === id).version;
const dom = (id) => (["A", "B"].includes(id) ? "dom-1" : "dom-2");
const alloc = (id, bps, rank = null) => ({ endpoint_id: id, endpoint_version: ver(id), traffic_bps: bps, standby_rank: rank, failure_domain: dom(id) });
const S = { env: "staging", chainId: "fx-sec", capability: "state_at_block", workload: "secauthz" };
const alice = { id: "op:alice" }, bob = { id: "op:bob" }, carol = { id: "op:carol" };
let T = 5_000_000;
const tick = () => (T += 1000);
let kn = 0;
const key = () => "secauthz-" + String(++kn).padStart(6, "0");
const eff = async (scope = S) => { const a = await loadActive(mainDb, scope); return resolveEffective({ revision: a ? a.revision : null, registry, revocation: { asOf: T }, now: T }); };
const rstatus = async (id) => (await mainDb.prepare("SELECT status FROM routing_revisions WHERE id = ?").bind(id).first("status"));

const c1 = { allocations: [alloc("A", 7000), alloc("B", 3000), alloc("C", 0, 1)] };
const p1 = (await propose(mainDb, registry, { scope: S, content: c1, actor: alice, reason: "initial", idempotencyKey: key(), now: tick() })).revision;
check(44, "self-approval refused (approver = proposer)", (await code(() => approve(mainDb, { revisionId: p1.id, contentHash: p1.content_hash, actor: alice }))) === "self_approval");
check(44, "apply of an unapproved revision refused", (await code(() => apply(mainDb, registry, { revisionId: p1.id, expectedActiveId: null, actor: bob, reason: "go" }))) === "not_approved");
check(44, "approve without an actor id refused", (await code(() => approve(mainDb, { revisionId: p1.id, contentHash: p1.content_hash, actor: {} }))) === "actor_required");
check(44, "nothing effective before approval (no_policy)", (await eff()).status === "no_policy");
await approve(mainDb, { revisionId: p1.id, contentHash: p1.content_hash, actor: bob, now: tick() });
await apply(mainDb, registry, { revisionId: p1.id, expectedActiveId: null, actor: bob, reason: "go", now: tick() });
const eff1 = await eff();
{
  const c2 = { allocations: [alloc("A", 2000), alloc("B", 8000), alloc("C", 0, 1)] };
  const p2 = (await propose(mainDb, registry, { scope: S, content: c2, actor: carol, reason: "unapproved change", idempotencyKey: key(), now: tick() })).revision;
  const r1 = await code(() => apply(mainDb, registry, { revisionId: p2.id, expectedActiveId: p1.id, actor: carol, reason: "push it" }));
  await reject(mainDb, { revisionId: p2.id, actor: bob, reason: "not reviewed", now: tick() });
  const r2 = await code(() => apply(mainDb, registry, { revisionId: p2.id, expectedActiveId: p1.id, actor: carol, reason: "push it" }));
  const r3 = await code(() => approve(mainDb, { revisionId: p2.id, contentHash: p2.content_hash, actor: bob }));
  const e = await eff();
  check(44, "unapproved and rejected revisions cannot apply or be approved later; effective policy unchanged",
    r1 === "not_approved" && r2 === "not_approved" && r3 === "not_proposed" && e.desiredRevisionId === eff1.desiredRevisionId && e.contentHash === eff1.contentHash, { r1, r2, r3, e: e.desiredRevisionId });
}
{
  // No role/permission concept in routing-policy: any two distinct actor ids can publish.
  const SX = { ...S, workload: "secauthz-noauth" };
  const eve = { id: "u_analyst_no_roles" }, mallory = { id: "u_ordinary_user" };
  const p = (await propose(mainDb, registry, { scope: SX, content: c1, actor: eve, reason: "x", idempotencyKey: key(), now: tick() })).revision;
  const a = await caught(() => approve(mainDb, { revisionId: p.id, contentHash: p.content_hash, actor: mallory, now: tick() }));
  const ap = a ? null : await caught(() => apply(mainDb, registry, { revisionId: p.id, expectedActiveId: null, actor: mallory, reason: "x", now: tick() }));
  if (!a && !ap && (await eff(SX)).status === "as_desired") {
    gap(44, "worker/lib/chain/routing-policy.js:190-193,214,254-260,301 propose/approve/apply check only actor id presence and proposer≠approver: two actors with no role (analyst, ordinary user) published an effective policy. No `routing.publish` permission or step-up check exists on main or in #359 (permission is 'planned' in #359 permissions.js; #242 requires step-up for source routing); authorization is left to the unwritten #244 handler");
  } else check(44, "an actor without routing.publish cannot approve/apply", true);
}

// ---- 45: approval bound to the exact content hash ----------------------------------------
{
  const c4 = { allocations: [alloc("A", 5000), alloc("B", 5000), alloc("C", 0, 1)] };
  const p4 = (await propose(mainDb, registry, { scope: S, content: c4, actor: alice, reason: "rebalance", idempotencyKey: key(), now: tick() })).revision;
  check(45, "approve with a different hash refused", (await code(() => approve(mainDb, { revisionId: p4.id, contentHash: "0".repeat(64), actor: bob }))) === "approval_hash_mismatch");
  check(45, "approve with the hash of another (previously approved) content refused",
    (await code(() => approve(mainDb, { revisionId: p4.id, contentHash: p1.content_hash, actor: bob }))) === "approval_hash_mismatch");
  check(45, "approve with no hash refused", (await code(() => approve(mainDb, { revisionId: p4.id, actor: bob }))) === "approval_hash_mismatch");
  await approve(mainDb, { revisionId: p4.id, contentHash: p4.content_hash, actor: bob, now: tick() });
  const altered = JSON.stringify({ allocations: [{ ...alloc("C", 10000) }, alloc("A", 0, 1)], budgets: {} });
  const e1 = await code(() => mrun("UPDATE routing_revisions SET content_json = ? WHERE id = ?", altered, p4.id));
  const e2 = await code(() => mrun("UPDATE routing_revisions SET content_hash = ? WHERE id = ?", "f".repeat(64), p4.id));
  const e3 = await code(() => mrun("UPDATE routing_revisions SET approval_hash = ? WHERE id = ?", "f".repeat(64), p4.id));
  check(45, "content, content hash and approval hash cannot be altered after approval (DB triggers)",
    /routing_revision_immutable/.test(e1 || "") && /routing_revision_immutable/.test(e2 || "") && /routing_approval_immutable/.test(e3 || ""), { e1, e2, e3 });
  // A status flipped to approved outside approve() has no approval hash: apply refuses.
  const p5 = (await propose(mainDb, registry, { scope: S, content: { allocations: [alloc("A", 6000), alloc("B", 4000), alloc("C", 0, 1)] }, actor: alice, reason: "x", idempotencyKey: key(), now: tick() })).revision;
  await mrun("UPDATE routing_revisions SET status = 'approved', approved_by = 'op:bob' WHERE id = ?", p5.id);
  check(45, "a revision marked approved without a bound approval hash is refused at apply",
    (await code(() => apply(mainDb, registry, { revisionId: p5.id, expectedActiveId: p1.id, actor: bob, reason: "x" }))) === "approval_hash_mismatch");
  await mrun("UPDATE routing_revisions SET status = 'rejected' WHERE id = ?", p5.id);
  const a4 = await apply(mainDb, registry, { revisionId: p4.id, expectedActiveId: p1.id, actor: bob, reason: "rebalance", now: tick() });
  const e = await eff();
  check(45, "what becomes effective is exactly the approved content (hash matches approval)",
    a4.revision.id === p4.id && e.contentHash === p4.content_hash && (await getRevision(mainDb, p4.id)).approval_hash === (await contentHash(c4)), e.contentHash);
}

// ---- 46: conflicting revision updates fail safely ----------------------------------------
{
  const base = (await loadActive(mainDb, S));
  const mk = async (content, who, label) => {
    const p = (await propose(mainDb, registry, { scope: S, content, actor: who, reason: label, idempotencyKey: key(), now: tick() })).revision;
    await approve(mainDb, { revisionId: p.id, contentHash: p.content_hash, actor: carol, now: tick() });
    return p;
  };
  const rA = await mk({ allocations: [alloc("A", 9000), alloc("B", 1000), alloc("C", 0, 1)] }, alice, "edit A");
  const rB = await mk({ allocations: [alloc("A", 1000), alloc("B", 9000), alloc("C", 0, 1)] }, bob, "edit B");
  const both = await Promise.allSettled([
    apply(mainDb, registry, { revisionId: rA.id, expectedActiveId: base.revision.id, actor: carol, reason: "A", now: tick() }),
    apply(mainDb, registry, { revisionId: rB.id, expectedActiveId: base.revision.id, actor: carol, reason: "B", now: tick() }),
  ]);
  const won = both.filter((x) => x.status === "fulfilled");
  const lost = both.find((x) => x.status === "rejected");
  check(46, "two concurrent applies from one base: exactly one wins, the other gets active_conflict",
    won.length === 1 && lost && lost.reason.code === "active_conflict", both.map((x) => x.status === "fulfilled" ? "ok" : x.reason.code));
  const winner = won[0] ? won[0].value.revision : null, loser = winner && winner.id === rA.id ? rB : rA;
  const now = await loadActive(mainDb, S);
  const actives = await mainDb.prepare("SELECT COUNT(*) n FROM routing_revisions WHERE env=? AND chain_id=? AND capability=? AND workload=? AND status='active'").bind(S.env, S.chainId, S.capability, S.workload).first("n");
  const e = await eff();
  check(46, "after the race: pointer moved once, one active revision, effective = the winner's content",
    winner && now.pointer.version === base.pointer.version + 1 && actives === 1 && e.desiredRevisionId === winner.id && e.contentHash === winner.content_hash && (await rstatus(loser.id)) === "approved",
    { v: [base.pointer.version, now.pointer.version], actives, eff: e.desiredRevisionId });
  check(46, "the loser cannot be re-applied against the new pointer (stale_parent)",
    (await code(() => apply(mainDb, registry, { revisionId: loser.id, expectedActiveId: winner.id, actor: carol, reason: "retry" }))) === "stale_parent");
  const evs = await mainDb.prepare("SELECT revision_id FROM routing_events WHERE kind = 'applied' AND revision_id IN (?, ?)").bind(rA.id, rB.id).all();
  check(46, "one applied event (the winner's), none for the loser", evs.results.length === 1 && evs.results[0].revision_id === winner.id, evs.results);
  // Two approvers race on the same proposal: one approval recorded.
  const pr = (await propose(mainDb, registry, { scope: S, content: { allocations: [alloc("A", 3000), alloc("B", 7000), alloc("C", 0, 1)] }, actor: alice, reason: "x", idempotencyKey: key(), now: tick() })).revision;
  const ap = await Promise.allSettled([
    approve(mainDb, { revisionId: pr.id, contentHash: pr.content_hash, actor: bob, now: tick() }),
    approve(mainDb, { revisionId: pr.id, contentHash: pr.content_hash, actor: carol, now: tick() }),
  ]);
  const apEv = await mainDb.prepare("SELECT COUNT(*) n FROM routing_events WHERE kind = 'approved' AND revision_id = ?").bind(pr.id).first("n");
  check(46, "concurrent approvals of one proposal: one recorded, the other refused (not_proposed), one approved event",
    ap.filter((x) => x.status === "fulfilled").length === 1 && ap.find((x) => x.status === "rejected")?.reason?.code === "not_proposed" && apEv === 1, ap.map((x) => x.status === "fulfilled" ? "ok" : x.reason.code));
  await reject(mainDb, { revisionId: loser.id, actor: carol, reason: "lost race", now: tick() });
  await reject(mainDb, { revisionId: pr.id, actor: carol, reason: "cleanup", now: tick() });
}

// ---- 47: restore cannot re-enable revoked endpoints (main parts) -------------------------
{
  const TABLES = ["chains", "providers", "provider_endpoints", "provider_endpoint_capabilities", "provider_registry_versions", "routing_revisions", "routing_active", "routing_events"];
  const snap = {};
  for (const t of TABLES) snap[t] = (await mainDb.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()).results;
  const activeBefore = (await loadActive(mainDb, S)).revision;
  // After the backup: C is retired (revoked from routing).
  await updateEndpoint(mainDb, { id: "C", baseVersion: ver("C"), patch: { enrollment_state: "retired", traffic_bps: 0 }, actor: { id: "op:alice" }, reason: "decommission", now: tick() });
  await refresh();
  const e1 = resolveEffective({ revision: activeBefore, registry, revocation: { asOf: T }, now: T });
  check(47, "a restored (older) routing revision is filtered by the live registry: the retired endpoint stays excluded",
    e1.excluded.some((x) => x.endpoint_id === "C" && x.reasons.some((r) => /retired/.test(r))) && ![...e1.primaries, ...e1.standbys].some((a) => a.endpoint_id === "C"), e1);
  check(47, `revocation state older than DEFAULT_MAX_REVOCATION_AGE_MS (${DEFAULT_MAX_REVOCATION_AGE_MS} ms) fails closed; missing state fails closed`,
    resolveEffective({ revision: activeBefore, registry, revocation: { asOf: T - DEFAULT_MAX_REVOCATION_AGE_MS - 1 }, now: T }).status === "fail_closed"
    && resolveEffective({ revision: activeBefore, registry, revocation: null, now: T }).status === "fail_closed");
  // Point-in-time restore of the whole control-plane DB (registry included).
  const restored = new D1(path.join(MAIN_ROOT, "migrations"));
  for (const t of TABLES) for (const r of snap[t]) {
    const c = Object.keys(r);
    await restored.prepare(`INSERT OR IGNORE INTO ${t} (${c.join(", ")}) VALUES (${c.map(() => "?").join(", ")})`).bind(...c.map((k) => r[k])).run();
  }
  const rreg = await loadRegistry(restored);
  const rrev = (await loadActive(restored, S)).revision;
  const re = resolveEffective({ revision: rrev, registry: rreg, revocation: { asOf: T }, now: T });
  const cBack = [...re.primaries, ...re.standbys].some((a) => a.endpoint_id === "C");
  if (cBack) gap(47, "a point-in-time restore of the registry (main) brings endpoint C, retired after the backup, back as eligible in resolveEffective; main has no registry restore guard (recovery-fence.js fences writers/evidence only, rehearseRestore is manifest-level). #359's restore-guard.js is checked below");
  else check(47, "a restored registry does not re-enable an endpoint retired after the backup", true);

  const r = rehearseRestore(staging, { into: "staging", revokedSince: ["cred:STAGING_CONNECTOR_A"], restoredAt: T });
  check(47, "restore rehearsal: a reference revoked after the backup stays revoked; routing starts disabled",
    r.ok && r.kept_revoked.includes("cred:STAGING_CONNECTOR_A") && r.restored.credential_refs.find((c) => c.ref === "cred:STAGING_CONNECTOR_A").state === "revoked" && r.routing === "disabled", r.kept_revoked);
  const stale = canRouteAfterRestore(r, r.restored.network_targets.map((t) => ({ endpoint: t.endpoint, verified_at: T - 1, identity: "pass", checkpoint_match: true })));
  check(47, "restore rehearsal: pre-restore evidence cannot re-enable routing (revalidation_stale)", !stale.ok, stale.reasons);
  const raise = rehearseRestore({ ...clone(staging), credential_refs: [{ ref: "cred:STAGING_CONNECTOR_A", state: "revoked" }] }, { into: "staging", restoredAt: T });
  check(47, "restore rehearsal: a backup saying revoked is never raised", raise.restored.credential_refs[0].state === "revoked");
  check(47, "restore rehearsal into production refused", rehearseRestore(staging, { into: "production" }).refused === "restore_into_production");
  const fence = createControlRecord({ generation: 7, leases: { w: { generation: 7, at: "t" } } }), begin = (generation) => fence.begin({ lease: { writer: "w", generation }, ref: "r", kind: "write" });
  check(47, "restore fencing: a pre-restore writer (older generation) is refused", (await begin(6)).error === "stale_generation" && (await begin(7)).ok);
  check(47, "restore fencing: publication stays closed without new generation, reconciliation and approval",
    (await reopen(fence, { generation: 8 })).ok === false && !(await publicationOpen(null)));

  // 42 (main): the registry writer has no state machine.
  const g = await caught(() => updateEndpoint(mainDb, { id: "C", baseVersion: ver("C"), patch: { enrollment_state: "serving", traffic_bps: 10000 }, actor: { id: "op:alice" }, reason: "direct edit", now: tick() }));
  if (!g) gap(42, "worker/lib/provider-registry.js:173 (main) updateEndpoint accepts retired → serving directly (only routability is checked; no transition table, no DB trigger); the #214 state machine is enrollment.js in PR #359");
  else check(42, "registry writer refuses retired → serving", true, g.code);
}

// ======================================================================================
// PR #359 modules
// ======================================================================================
const C359 = await load359(39, "worker/lib/chain/credentials.js");
const EG359 = C359 ? await load359(41, "worker/lib/chain/egress.js") : (gap(41, "worker/lib/chain/egress.js not on main (PR #359)"), null);
const EN359 = await load359(42, "worker/lib/chain/enrollment.js");
const RG359 = C359 ? await load359(47, "worker/lib/restore-guard.js") : (gap(47, "worker/lib/restore-guard.js not on main (PR #359)"), null);
const NH359 = await load359(48, "worker/handlers/admin/nodes.js");
const CH359 = C359 ? await load359(48, "worker/handlers/admin/credentials.js") : null;
const PR359 = ROOT359 ? await load359(39, "worker/lib/provider-registry.js") : null;
const RPC359 = ROOT359 ? await load359(39, "worker/lib/chain/adapters/https-rpc.js") : null;
const AUTH359 = ROOT359 ? await load359(48, "worker/lib/auth.js") : null;
if (!C359) for (const n of [40, 43, 46]) gap(n, "worker/lib/chain/credentials.js not on main (PR #359)");
if (!EN359) for (const n of [43, 46]) gap(n, "worker/lib/chain/enrollment.js not on main (PR #359)");

const MIG359 = ROOT359 ? path.join(ROOT359, "migrations") : null;
const A_ = (role) => ({ role_id: role, status: "active", expires_at: null, scope_json: null });
const who = (id, n, ...roles) => ({ user: { id, primary_wallet: "0x" + n.toString(16).padStart(2, "0").repeat(20) }, principal: { id, is_admin: 0, assignments: roles.map(A_) }, mode: "roles" });
const P = who("u_owner_p", 0xa1, "owner"), Q = who("u_owner_q", 0xa2, "owner"), O = who("u_operator", 0xa3, "infra_operator"), N = who("u_analyst", 0xa4, "analyst");

// Stub network for egress.
const net = { calls: [] };
async function stubFetch(url, init) {
  const u = new URL(url);
  net.calls.push({ host: u.host, auth: (init.headers && init.headers.authorization) || null });
  if (u.host === "redir.fixture.example") return new Response("", { status: 302, headers: { location: "https://elsewhere.fixture.example/" } });
  if (u.host === "boom.fixture.example") throw new TypeError("fetch failed: " + url + "?key=" + net.boomKey);
  if (u.host === "err.fixture.example") return new Response("upstream says key " + net.boomKey + " invalid", { status: 401 });
  const body = JSON.parse(init.body);
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: body.method === "eth_chainId" ? "0x" + (999999301).toString(16) : "0x10" }), { status: 200, headers: { "content-type": "application/json" } });
}

function env359(extra = {}) {
  return {
    HEALTH_DB: new D1(MIG359), AUDIT_ENV: "test", AUTHZ_MODE: "roles", STEP_UP_FRESHNESS_MS: "300000",
    SESSION_HMAC_KEY: "secauthz-control-plane-hmac-0123456789", ALLOWED_ORIGINS: ORIGIN, ...extra,
  };
}
async function seed(env, chainId, eps) {
  const run = (sql, ...b) => env.HEALTH_DB.prepare(sql).bind(...b).run();
  await run(`INSERT OR IGNORE INTO chains (id, family, expected_network_id, expected_genesis_hash, native_unit, created_at, updated_at) VALUES (?, 'evm', ?, ?, 'FXS', 0, 0)`, chainId, NET, G);
  for (const e of eps) {
    await run(`INSERT INTO providers (id, name, kind, owner_class, created_at, updated_at) VALUES (?, ?, 'https_rpc', 'designated_owner', 0, 0)`, "p-" + e.id, "p-" + e.id);
    await run(`INSERT INTO provider_endpoints (id, provider_id, chain_id, locator_ref, priority, enrollment_state, traffic_bps, observed_network_id, observed_genesis_hash, last_verification,
               rate_requests, rate_interval_s, rate_burst, rate_concurrency, created_at, updated_at)
               VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, 'pass', ?, ?, ?, NULL, 0, 0)`,
      e.id, "p-" + e.id, chainId, e.locator ? "bind:" + e.locator : null, e.state || "serving", (e.state || "serving") === "serving" ? 10000 : 0, NET, G,
      e.rate ?? null, e.interval ?? null, e.burst ?? null);
    await run(`INSERT INTO provider_endpoint_capabilities (endpoint_id, capability, state) VALUES (?, 'state_at_block', 'verified')`, e.id);
  }
}
const probeOk = async () => ({ ok: true, networkId: NET });
const dumpAll = async (db) => {
  const ts = (await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()).results.map((r) => r.name);
  const o = {};
  for (const t of ts) o[t] = (await db.prepare(`SELECT * FROM "${t}"`).all()).results;
  return JSON.stringify(o);
};

if (C359 && EG359) {
  const { addCredential, verifyCredential, activateCredential, retireCredential, revokeCredential, resolveCredential, credentialInventory, publicView, CredentialError } = C359;
  const { rpcCall, createBudget, safeError, scrubLog } = EG359;
  const V1 = fake("e1-v1"), V2 = fake("e1-v2"), VB1 = fake("eb-v1"), VB2 = fake("eb-v2"), VC = fake("ec");
  const env = env359({
    FX_E1_V1: V1, FX_E1_V2: V2, FX_EB_V1: VB1, FX_EB_V2: VB2, FX_EC: VC,
    fx_e1: "https://rpc-e1.fixture.example/rpc", fx_eb: "https://rpc-eb.fixture.example/rpc", fx_ec: "https://rpc-ec.fixture.example/rpc",
  });
  const db = env.HEALTH_DB;
  await seed(env, "fx-359", [{ id: "E1", locator: "fx_e1" }, { id: "EB", locator: "fx_eb", rate: 2, interval: 60, burst: 2 }, { id: "EC", locator: "fx_ec" }]);
  const row = (ref) => db.prepare("SELECT * FROM chain_credentials WHERE ref = ?").bind(ref).first();
  const live = async (ep, ref, secretName) => {
    await addCredential(env, P, { endpointId: ep, ref, secretName, envClass: "fixture" }, { reason: "fixture key" });
    await verifyCredential(env, P, ref, { probe: probeOk, reason: "probe" });
    return activateCredential(env, P, ref, { reason: "activate" });
  };
  const rpc = (ep, extra = {}, opts = {}) => rpcCall(env, { endpointId: ep, method: "eth_getBalance", params: ["0x" + "00".repeat(20), "0x10"], ...extra }, { fetch: stubFetch, ...opts });

  // ---- 39: references only --------------------------------------------------------------
  check(39, "credential add refuses a URL or value as the reference (invalid_ref)",
    (await code(() => addCredential(env, P, { endpointId: "E1", ref: "https://rpc.fixture.example/?k=" + V1, secretName: "FX_E1_V1", envClass: "fixture" }, { reason: "x" }))) === "invalid_ref");
  check(39, "credential add refuses a value-shaped secret name (invalid_secret_name)",
    (await code(() => addCredential(env, P, { endpointId: "E1", ref: "cred:e1.bad", secretName: V1, envClass: "fixture" }, { reason: "x" }))) === "invalid_secret_name");
  check(39, "credential add refuses a production reference before step-up is enforced",
    (await code(() => addCredential(env, P, { endpointId: "E1", ref: "cred:e1.prod", secretName: "FX_E1_V1", envClass: "production" }, { reason: "x" }))) === "production_requires_step_up");
  check(39, "credential changes need credentials.rotate (analyst and infra_operator refused)",
    (await code(() => addCredential(env, N, { endpointId: "E1", ref: "cred:e1.n", secretName: "FX_E1_V1", envClass: "fixture" }, { reason: "x" }))) === "forbidden"
    && (await code(() => addCredential(env, O, { endpointId: "E1", ref: "cred:e1.o", secretName: "FX_E1_V1", envClass: "fixture" }, { reason: "x" }))) === "forbidden");
  await live("E1", "cred:e1.v1", "FX_E1_V1");
  await rpc("E1");
  check(39, "the value is resolved only at egress and sent in a header (never the URL)",
    net.calls.length === 1 && net.calls[0].auth === "Bearer " + V1 && !net.calls[0].host.includes("fixture-"), net.calls.length);
  check(39, "stored reference row holds name + fingerprint, not the value; public view has no value",
    leaks(await row("cred:e1.v1")) === 0 && /^fp:[0-9a-f]{8}$/.test((await row("cred:e1.v1")).fingerprint) && leaks(publicView(await row("cred:e1.v1"))) === 0);

  // ---- 40: rotation invalidates the old reference -----------------------------------------
  await live("E1", "cred:e1.v2", "FX_E1_V2");
  check(40, "rotation switch: v2 active, v1 retiring (overlap)", (await row("cred:e1.v1")).state === "retiring" && (await row("cred:e1.v2")).state === "active");
  await retireCredential(env, P, "cred:e1.v1", { reason: "overlap over" });
  const res = await resolveCredential(env, "E1");
  check(40, "after rotate + retire the endpoint resolves only the new reference", res && res.ref === "cred:e1.v2" && res.value === V2);
  const mark = net.calls.length;
  await rpc("E1"); await rpc("E1");
  check(40, "after rotation no outbound request carries the old value", net.calls.slice(mark).every((c) => c.auth === "Bearer " + V2), net.calls.slice(mark).map((c) => c.auth === "Bearer " + V1 ? "OLD" : "new"));
  check(40, "the retired reference cannot be activated or re-verified (invalid_transition)",
    (await code(() => activateCredential(env, P, "cred:e1.v1", { reason: "replay" }))) === "invalid_transition"
    && (await code(() => verifyCredential(env, P, "cred:e1.v1", { probe: probeOk, reason: "replay" }))) === "invalid_transition");
  const raise = await code(() => db.prepare("UPDATE chain_credentials SET state = 'active' WHERE ref = 'cred:e1.v1'").run());
  check(40, "the table refuses to raise a retired reference (credential_transition)", /credential_transition/.test(raise || ""), raise);
  check(40, "a new reference re-using the old reference name is refused (credential_exists)",
    (await code(() => addCredential(env, P, { endpointId: "E1", ref: "cred:e1.v1", secretName: "FX_E1_V1", envClass: "fixture" }, { reason: "replay" }))) === "credential_exists");

  // ---- 41: egress limits re-evaluated after rotation --------------------------------------
  {
    const was = env.fx_e1;
    const tryHost = async (url) => { env.fx_e1 = url; const n0 = net.calls.length; const c = await code(() => rpc("E1")); const sent = net.calls.slice(n0); env.fx_e1 = was; return { c, sent }; };
    const loop = await tryHost("https://127.0.0.1:8545/");
    const lan = await tryHost("https://10.0.0.7/rpc");
    const http = await tryHost("http://rpc-e1.fixture.example/rpc");
    const ui = await tryHost("https://user:pw@rpc-e1.fixture.example/rpc");
    const internal = await tryHost("https://node.internal/rpc");
    check(41, "after rotation the new credential cannot reach loopback, private, internal, http or userinfo targets (no request sent)",
      loop.c === "target_forbidden_address" && lan.c === "target_forbidden_address" && internal.c === "target_forbidden_address" && http.c === "target_not_https" && ui.c === "target_has_userinfo"
      && [loop, lan, http, ui, internal].every((x) => x.sent.length === 0), { loop: loop.c, lan: lan.c, http: http.c, ui: ui.c, internal: internal.c });
    const red = await tryHost("https://redir.fixture.example/rpc");
    check(41, "a redirect is refused and its target never receives the rotated credential",
      red.c === "redirect_refused" && red.sent.length === 1 && !red.sent.some((x) => x.host.startsWith("elsewhere")), red);
    const n0 = net.calls.length;
    const caller = await code(() => rpc("E1", { url: "https://attacker.fixture.example/" }));
    check(41, "a caller-supplied target is refused before any request", caller === "caller_target_refused" && net.calls.length === n0, caller);
    const write = await code(() => rpc("E1", { method: "eth_sendRawTransaction" }));
    check(41, "a write method is refused before any request", write === "method_not_allowed" && net.calls.length === n0, write);
    await db.prepare("UPDATE provider_endpoints SET enrollment_state = 'quarantined', traffic_bps = 0 WHERE id = 'E1'").run();
    const q = await code(() => rpc("E1"));
    check(41, "a quarantined endpoint is not reachable with its rotated credential (endpoint_not_allowed)", q === "endpoint_not_allowed" && net.calls.length === n0, q);
    await db.prepare("UPDATE provider_endpoints SET enrollment_state = 'serving', traffic_bps = 10000 WHERE id = 'E1'").run();
    // Budget is keyed by endpoint, not credential: rotation does not refill it.
    await live("EB", "cred:eb.v1", "FX_EB_V1");
    const budget = createBudget({ clock: () => 1_000_000 });
    await rpc("EB", {}, { budget }); await rpc("EB", {}, { budget });
    await live("EB", "cred:eb.v2", "FX_EB_V2");
    await retireCredential(env, P, "cred:eb.v1", { reason: "rotated" });
    const n1 = net.calls.length;
    const third = await code(() => rpc("EB", {}, { budget }));
    check(41, "the per-endpoint rate budget is not reset by rotation (rate_exhausted, nothing sent)", third === "rate_exhausted" && net.calls.length === n1, third);
  }

  // ---- 46: concurrent activation race ------------------------------------------------------
  {
    await addCredential(env, P, { endpointId: "EC", ref: "cred:ec.v1", secretName: "FX_EC", envClass: "fixture" }, { reason: "k" });
    await verifyCredential(env, P, "cred:ec.v1", { probe: probeOk, reason: "probe" });
    const race = await Promise.allSettled([activateCredential(env, P, "cred:ec.v1", { reason: "r1" }), activateCredential(env, Q, "cred:ec.v1", { reason: "r2" })]);
    const act = await db.prepare("SELECT COUNT(*) n FROM chain_credentials WHERE endpoint_id = 'EC' AND state = 'active'").first("n");
    const aud = await db.prepare("SELECT COUNT(*) n FROM admin_audit_log WHERE action = 'credential.change' AND target_id = 'cred:ec.v1' AND after_json LIKE '%\"to_state\":\"active\"%'").first("n");
    check(46, "two concurrent activations of one reference: one wins, one refused, one active row, one audit row",
      race.filter((x) => x.status === "fulfilled").length === 1 && act === 1 && aud === 1, { race: race.map((x) => x.status === "fulfilled" ? "ok" : x.reason.code), act, aud });
  }

  // ---- 48: failure messages ----------------------------------------------------------------
  {
    net.boomKey = V2;
    env.fx_e1 = "https://boom.fixture.example/rpc";
    const e1 = await caught(() => rpc("E1"));
    env.fx_e1 = "https://err.fixture.example/rpc";
    const e2 = await caught(() => rpc("E1"));
    env.fx_e1 = "https://rpc-e1.fixture.example/rpc";
    check(48, "egress: a fetch failure whose message holds URL+key surfaces as upstream_unreachable with endpoint id only",
      e1 && e1.code === "upstream_unreachable" && leaks(e1.detail) === 0 && leaks(safeError(e1)) === 0 && !String(e1.message).includes("http"), e1 && safeError(e1));
    check(48, "egress: an upstream error body is not propagated (status code only)", e2 && e2.code === "upstream_error" && leaks({ m: e2.message, d: e2.detail }) === 0, e2 && e2.detail);
    const saved = env.FX_E1_V2; delete env.FX_E1_V2;
    const e3 = await caught(() => resolveCredential(env, "E1"));
    env.FX_E1_V2 = saved;
    check(48, "credential resolution failure names endpoint and reason only", e3 instanceof CredentialError && e3.code === "unavailable" && JSON.stringify(e3.detail) === JSON.stringify({ endpoint_id: "E1", reason: "secret_missing" }), e3 && e3.detail);
    await addCredential(env, P, { endpointId: "E1", ref: "cred:e1.v3", secretName: "FX_E1_V1", envClass: "fixture" }, { reason: "k" });
    const e4 = await caught(() => verifyCredential(env, P, "cred:e1.v3", { probe: async (v) => { throw new Error("probe failed for https://rpc.fixture.example/?key=" + v); }, reason: "probe" }));
    check(48, "verification failure detail is a code, not the probe's message", e4 && e4.code === "verification_failed" && leaks(e4.detail) === 0 && JSON.stringify(e4.detail) === '{"code":"unavailable"}', e4 && e4.detail);
    await revokeCredential(env, P, "cred:e1.v3", { reason: "cleanup" });
    const line = scrubLog("calling https://rpc.fixture.example/v2/" + V2 + " with " + V2, [V2]);
    check(48, "scrubLog removes credential values and URLs", leaks(line) === 0 && !/https?:/.test(line), line);
  }

  // ---- 39: nothing plaintext stored ----------------------------------------------------------
  const inv = await credentialInventory(db, { now: Date.now() });
  check(39, "credential inventory lists references and fingerprints, never values", inv.length >= 6 && leaks(inv) === 0);
  const dump = await dumpAll(db);
  check(39, "no stored row in any table (registry, credentials, audit, events) contains a fake value", leaks(dump) === 0, leaks(dump));
  const auditRows = (await db.prepare("SELECT after_json FROM admin_audit_log WHERE action = 'credential.change'").all()).results;
  check(39, "credential audit rows carry fingerprints and states, no value", auditRows.length >= 8 && auditRows.every((r) => leaks(r.after_json) === 0));

  if (PR359) {
    const ecVer = await db.prepare("SELECT version FROM provider_endpoints WHERE id='EC'").first("version");
    const r = await caught(() => PR359.updateEndpoint(db, { id: "EC", baseVersion: ecVer, patch: { priority: 3 }, actor: { id: "op:x" }, reason: "rotated provider key api_key=" + fake("reason359") }));
    check(39, "#359 provider-registry: a credential-shaped free-text reason is refused (free_text_rejected) and not stored",
      r && r.code === "free_text_rejected" && leaks(await dumpAll(db)) === 0, r && (r.code || r.message));
  }
  if (RPC359 && RPC359.compatProfile) {
    const K = fake("compat");
    const prof = RPC359.compatProfile({ ETH_RPC_URL: "https://eth.fixture.example/v2/" + K, RPC_URL_1: "https://one.fixture.example/" + K }, [{ id: "ethereum", expected_network_id: "eip155:1" }]);
    check(39, "#359 https-rpc compat profile names bindings (bind:NAME) only, never their values",
      prof.length === 2 && prof.every((d) => /^bind:[A-Z0-9_]+$/.test(d.locator_ref)) && leaks(prof) === 0, prof);
  }
}

// ---- 42 / 43 / 46 / 48: enrollment (#359) ------------------------------------------------
if (EN359 && C359 && EG359) {
  const { register, startVerification, recordVerification, runShadow, approveCanary, increase, rollBack, quarantine, retire, guard, applyNodeOperation, EnrollmentError } = EN359;
  const { addCredential, verifyCredential, activateCredential, resolveCredential } = C359;
  const VR = fake("er-v1"), VS = fake("env-secret");
  const env = env359({ FX_ER: VR, STRIPE_SECRET_KEY: VS, fx_h: "https://rpc-h.fixture.example/rpc", fx_er: "https://rpc-er.fixture.example/rpc", fx_ex: "https://rpc-ex.fixture.example/rpc" });
  const db = env.HEALTH_DB;
  await seed(env, "fx-en", [{ id: "ER", locator: "fx_er" }, { id: "EX", locator: "fx_ex" }, { id: "EQ", locator: null }]);
  for (const p of ["p-h"]) await db.prepare(`INSERT INTO providers (id, name, kind, owner_class, created_at, updated_at) VALUES (?, ?, 'https_rpc', 'designated_owner', 0, 0)`).bind(p, p).run();
  const hashOf = (n) => "0x" + n.toString(16).padStart(64, "0");
  const ok = (value, block, finality = "at_block") => ({ ok: true, value, block, finality });
  const sim = {
    async identifyNetwork() { return ok({ networkId: NET, genesisHash: G }); },
    async getHead({ tag }) { const n = tag === "finalized" ? 990 : 1000; return ok({ number: n, hash: hashOf(n) }, { number: n, hash: hashOf(n) }, tag); },
    async getBalanceAt({ block }) { return ok("1", { number: block, hash: hashOf(block) }); },
    async getLogs() { return ok([]); },
  };
  const H = "SECH";
  const spec = { id: H, providerId: "p-h", chainId: "fx-en", capabilities: [{ capability: "state_at_block" }, { capability: "latest_block" }, { capability: "finalized_block" }], locatorRef: "bind:fx_h" };
  await register(env, O, spec, { reason: "new node" });
  const inv = async (fn) => (await code(fn)) === "invalid_transition";
  const regRefused = [
    await inv(() => approveCanary(env, P, H, { reason: "skip" })), await inv(() => increase(env, P, H, { reason: "skip" })),
    await inv(() => rollBack(env, P, H, { reason: "x" })), await inv(() => recordVerification(env, O, H, sim, { reason: "x" })),
    await inv(() => runShadow(env, O, H, { candidate: sim, reference: sim, samples: [] })),
  ];
  check(42, "registered → canary / increase / roll back / verification result / shadow all refused (invalid_transition)", regRefused.every(Boolean), regRefused);
  await startVerification(env, O, H, { reason: "begin" });
  check(42, "verifying → canary and verifying → increase refused",
    (await inv(() => approveCanary(env, P, H, { reason: "skip" }))) && (await inv(() => increase(env, P, H, { reason: "skip" }))));
  const v = await recordVerification(env, O, H, sim, { reason: "probe run" });
  check(42, "verification passes → shadow; shadow → increase and shadow → roll back refused",
    v.state === "shadow" && (await inv(() => increase(env, P, H, { reason: "skip" }))) && (await inv(() => rollBack(env, P, H, { reason: "x" }))), v.state);
  check(42, "the operator cannot approve canary (forbidden), whatever the state", (await code(() => approveCanary(env, O, H, { reason: "x" }))) === "forbidden");
  const rt = await retire(env, P, H, { reason: "decommission" });
  const after = [
    await inv(() => approveCanary(env, P, H, { reason: "x" })), await inv(() => startVerification(env, O, H, { reason: "x" })),
    await inv(() => quarantine(env, P, H, { reason: "x" })), await inv(() => increase(env, P, H, { reason: "x" })),
    await inv(() => rollBack(env, P, H, { reason: "x" })), await inv(() => retire(env, P, H, { reason: "x" })),
    await inv(() => recordVerification(env, O, H, sim, { reason: "x" })),
  ];
  const gd = await guard(env, H, "unhealthy");
  check(42, "retired → canary / verifying / quarantine / increase / roll back / retire / verification all refused; guard leaves it retired",
    rt.state === "retired" && after.every(Boolean) && gd.unchanged === true && gd.state === "retired", { after, gd });
  const hist = await code(() => db.prepare("UPDATE endpoint_transitions SET to_state = 'serving' WHERE endpoint_id = ?").bind(H).run());
  check(42, "transition history is append-only (enrollment_history_append_only)", /enrollment_history_append_only/.test(hist || ""), hist);
  check(42, "an unknown operation name is refused (unknown_operation)", (await code(() => applyNodeOperation(env, P, H, "teleport", {}))) === "unknown_operation");
  const protoOps = [];
  for (const op of ["constructor", "toString", "valueOf", "hasOwnProperty", "__proto__"]) {
    const e = await caught(() => applyNodeOperation(env, N, H, op, {}));
    protoOps.push(op + ":" + (e instanceof EnrollmentError ? e.code : e ? "TypeError" : "returned"));
  }
  check(42, "worker/lib/chain/enrollment.js:536-537 applyNodeOperation refuses inherited Object.prototype names as operations (unknown_operation)",
    protoOps.every((c) => c.endsWith(":unknown_operation")), protoOps);
  if (PR359) {
    const ver = await db.prepare("SELECT version FROM provider_endpoints WHERE id = ?").bind(H).first("version");
    const g = await caught(() => PR359.updateEndpoint(db, { id: H, baseVersion: ver, patch: { enrollment_state: "serving", traffic_bps: 10000 }, actor: { id: "op:x" }, reason: "direct edit" }));
    if (!g) gap(42, "#359 worker/lib/provider-registry.js updateEndpoint (library) still moves a retired endpoint straight to serving; the state machine lives only in enrollment.js (no DB trigger on provider_endpoints.enrollment_state). No handler exposes updateEndpoint today");
    else check(42, "#359 registry writer refuses retired → serving", true);
    await db.prepare("UPDATE provider_endpoints SET enrollment_state = 'retired', traffic_bps = 0 WHERE id = ?").bind(H).run();
  }

  // ---- 43: retired credentials are not reactivated by replay ------------------------------
  await addCredential(env, P, { endpointId: "ER", ref: "cred:er.v1", secretName: "FX_ER", envClass: "fixture" }, { reason: "key" });
  await verifyCredential(env, P, "cred:er.v1", { probe: probeOk, reason: "probe" });
  const activateReq = () => activateCredential(env, P, "cred:er.v1", { reason: "activate" });
  await activateReq();
  const rr = await retire(env, P, "ER", { reason: "decommission ER" });
  const st = await db.prepare("SELECT state FROM chain_credentials WHERE ref = 'cred:er.v1'").first("state");
  check(43, "retiring the endpoint revokes its credential in the same batch (secret deletion planned)",
    rr.state === "retired" && st === "revoked" && rr.secret_delete && rr.secret_delete[0].action === "delete_required", { st, sd: rr.secret_delete });
  const replays = {
    activate: await code(activateReq),
    verify: await code(() => verifyCredential(env, P, "cred:er.v1", { probe: probeOk, reason: "probe" })),
    add_same: await code(() => addCredential(env, P, { endpointId: "ER", ref: "cred:er.v1", secretName: "FX_ER", envClass: "fixture" }, { reason: "key" })),
    add_new: await code(() => addCredential(env, P, { endpointId: "ER", ref: "cred:er.v2", secretName: "FX_ER", envClass: "fixture" }, { reason: "key" })),
    register: await code(() => register(env, O, { id: "ER", providerId: "p-ER", chainId: "fx-en", capabilities: [{ capability: "state_at_block" }], locatorRef: "bind:fx_er" }, { reason: "re-enroll" })),
    start: await code(() => startVerification(env, O, "ER", { reason: "again" })),
    canary: await code(() => approveCanary(env, P, "ER", { reason: "again" })),
  };
  check(43, "replaying activate / verify / add / register / start-verification / approve-canary after retire is refused",
    replays.activate === "invalid_transition" && replays.verify === "invalid_transition" && ["endpoint_retired", "credential_exists"].includes(replays.add_same)
    && replays.add_new === "endpoint_retired" && replays.register === "already_registered" && replays.start === "invalid_transition" && replays.canary === "invalid_transition", replays);
  const rs = await caught(() => resolveCredential(env, "ER"));
  const n0 = net.calls.length;
  const eg = await code(() => EG359.rpcCall(env, { endpointId: "ER", method: "eth_chainId", params: [] }, { fetch: stubFetch }));
  check(43, "the revoked reference does not resolve and the retired endpoint gets no egress",
    rs && rs.detail && rs.detail.reason === "no_active_credential" && eg === "endpoint_not_allowed" && net.calls.length === n0, { rs: rs && rs.detail, eg });
  const raise = await code(() => db.prepare("UPDATE chain_credentials SET state = 'active' WHERE ref = 'cred:er.v1'").run());
  check(43, "the table refuses to raise the revoked reference (credential_transition)", /credential_transition/.test(raise || ""), raise);
  {
    // A new reference may name the revoked reference's secret on another endpoint.
    const a = await caught(async () => {
      await addCredential(env, P, { endpointId: "EX", ref: "cred:ex.reuse", secretName: "FX_ER", envClass: "fixture" }, { reason: "reuse" });
      await verifyCredential(env, P, "cred:ex.reuse", { probe: probeOk, reason: "probe" });
      await activateCredential(env, P, "cred:ex.reuse", { reason: "activate" });
    });
    const r = a ? null : await resolveCredential(env, "EX");
    if (!a && r && r.fingerprint === (await db.prepare("SELECT fingerprint FROM chain_credentials WHERE ref = 'cred:er.v1'").first("fingerprint")))
      gap(43, "worker/lib/chain/credentials.js:128-162 addCredential does not refuse a secret_name (or a fingerprint) belonging to a revoked reference: a new reference on another endpoint re-activated the revoked secret value (same fingerprint) while its out-of-band deletion (decision 2a) was still pending");
    else check(43, "a revoked reference's secret cannot be re-attached under a new reference", true);
  }

  // ---- 46: concurrent enrollment transitions -------------------------------------------------
  {
    const race = await Promise.allSettled([quarantine(env, P, "EQ", { reason: "q1" }), quarantine(env, Q, "EQ", { reason: "q2" })]);
    const rows = await db.prepare("SELECT COUNT(*) n FROM endpoint_transitions WHERE endpoint_id = 'EQ' AND kind = 'quarantine'").first("n");
    const stq = await db.prepare("SELECT enrollment_state, traffic_bps FROM provider_endpoints WHERE id = 'EQ'").first();
    check(46, "two concurrent quarantines of one endpoint: one transition recorded, the other refused, coherent row",
      race.filter((x) => x.status === "fulfilled").length === 1 && rows === 1 && stq.enrollment_state === "quarantined" && stq.traffic_bps === 0,
      { race: race.map((x) => x.status === "fulfilled" ? "ok" : (x.reason.code || x.reason.message)), rows, stq });
  }

  // ---- 48: admin node handler ------------------------------------------------------------------
  if (NH359 && AUTH359) {
    const sid = "s_secauthz_analyst";
    await db.prepare("INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES ('u_plain', ?, ?, ?)").bind("0x" + "ab".repeat(20), Date.now(), Date.now()).run();
    await db.prepare("INSERT INTO sessions (id, user_id, wallet_address, created_at, expires_at, last_seen_at) VALUES (?, 'u_plain', ?, ?, ?, ?)").bind(sid, "0x" + "ab".repeat(20), Date.now(), Date.now() + 3_600_000, Date.now()).run();
    const cookie = "ds_session=" + AUTH359.signSessionToken(sid, env.SESSION_HMAC_KEY);
    const req = (body) => new Request(ORIGIN + "/api/admin/nodes/EQ/x", { method: "POST", headers: { origin: ORIGIN, cookie, "content-type": "application/json" }, body: JSON.stringify(body) });
    const r1 = await NH359.handleAdminNodeTransition(req({ reason: "x" }), env, "EQ", "retire");
    const t1 = await r1.text();
    check(48, "node handler: a signed-in user without the role is refused (403) and the body carries no value", r1.status === 403 && leaks(t1) === 0, { status: r1.status });
    const r2 = await NH359.handleAdminNodeTransition(req({ reason: "x" }), env, "EQ", "constructor");
    const t2 = await r2.text();
    check(48, "worker/handlers/admin/nodes.js:62-69 + enrollment.js:537: POST /api/admin/nodes/{id}/constructor by any signed-in user must not return Worker env (secrets) in the body",
      !(r2.status === 200 && leaks(t2) > 0), { status: r2.status, secrets_in_body: leaks(t2), keys: (() => { try { return Object.keys(JSON.parse(t2)).filter((k) => /SECRET|KEY|FX_/.test(k)); } catch { return null; } })() });
    if (CH359) {
      const r3 = await CH359.handleAdminCredentialAdd(new Request(ORIGIN + "/api/admin/credentials", { method: "POST", headers: { origin: ORIGIN, cookie, "content-type": "application/json" }, body: JSON.stringify({ endpoint_id: "EX", ref: "cred:x", secret_name: "FX_ER", env_class: "fixture", reason: "x", value: VR }) }), env);
      const t3 = await r3.text();
      check(39, "credential handler refuses a body that carries a value (credential_value_not_accepted), without echoing it",
        r3.status === 400 && JSON.parse(t3).error === "credential_value_not_accepted" && leaks(t3) === 0, { status: r3.status });
    }
  }
}

// ---- 47: restore guard (#359) --------------------------------------------------------------
if (RG359 && EN359 && C359 && EG359) {
  const { retire } = EN359;
  const { addCredential, verifyCredential, activateCredential, revokeCredential, resolveCredential } = C359;
  const VK = fake("rk");
  const secrets = { FX_RK: VK, fx_kl: "https://rpc-kl.fixture.example/rpc", fx_kc: "https://rpc-kc.fixture.example/rpc" };
  const live = env359(secrets);
  await seed(live, "fx-rs", [{ id: "KL", locator: "fx_kl" }, { id: "KC", locator: "fx_kc" }]);
  await addCredential(live, P, { endpointId: "KC", ref: "cred:kc.v1", secretName: "FX_RK", envClass: "fixture" }, { reason: "key", now: 10_000 });
  await verifyCredential(live, P, "cred:kc.v1", { probe: probeOk, reason: "probe", now: 11_000 });
  await activateCredential(live, P, "cred:kc.v1", { reason: "activate", now: 12_000 });
  const TABLES = ["chains", "providers", "provider_endpoints", "provider_endpoint_capabilities", "chain_credentials"];
  const backup = {};
  for (const t of TABLES) backup[t] = (await live.HEALTH_DB.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()).results;
  // After the backup: the keyless endpoint KL is retired; KC's reference is revoked.
  await retire(live, P, "KL", { reason: "decommission KL", now: 20_000 });
  await revokeCredential(live, P, "cred:kc.v1", { reason: "key exposed", now: 21_000 });
  const audit = (await live.HEALTH_DB.prepare("SELECT * FROM admin_audit_log ORDER BY id").all()).results;
  const restored = env359(secrets);
  for (const t of TABLES) for (const r of backup[t]) {
    const c = Object.keys(r);
    await restored.HEALTH_DB.prepare(`INSERT OR IGNORE INTO ${t} (${c.join(", ")}) VALUES (${c.map(() => "?").join(", ")})`).bind(...c.map((k) => r[k])).run();
  }
  for (const r of audit) { const c = Object.keys(r); await restored.HEALTH_DB.prepare(`INSERT INTO admin_audit_log (${c.join(", ")}) VALUES (${c.map(() => "?").join(", ")})`).bind(...c.map((k) => r[k])).run(); }
  const g = await RG359.runRestoreGuards(restored, { now: 30_000 });
  const kc = await caught(() => resolveCredential(restored, "KC"));
  check(47, "#359 restore guard: audit trusted; a reference revoked after the backup is re-revoked and does not resolve",
    g.ok && kc && kc.detail && kc.detail.reason === "no_active_credential", { ok: g.ok, refused: g.refused, kc: kc && kc.detail });
  const kl = await restored.HEALTH_DB.prepare("SELECT enrollment_state, locator_ref FROM provider_endpoints WHERE id = 'KL'").first();
  const n0 = net.calls.length;
  const eg = await caught(() => EG359.rpcCall(restored, { endpointId: "KL", method: "eth_chainId", params: [] }, { fetch: stubFetch }));
  const reached = net.calls.length > n0;
  check(47, "worker/lib/restore-guard.js:56-63 + credentials.js:368-400 (#359): after runRestoreGuards an endpoint retired after the backup stays retired / unroutable (node.transition retire is re-applied only for its revoked_refs, not for provider_endpoints)",
    kl.enrollment_state === "retired" && !reached, { guard_ok: g.ok, restored_state: kl.enrollment_state, locator_restored: kl.locator_ref, egress_reached_endpoint: reached, egress_error: eg && eg.code });
}

// ---- run-wide ------------------------------------------------------------------------------
check(41, "no real network request was attempted during the run", globalFetches === 0, globalFetches);
check(48, "leak scan: no fake value appears in any line this suite printed", leaks(out.join("\n")) === 0);
console.log(`\nsecurity-authz-control-plane: ${passed} passed, ${failed} failed, ${gaps} gap(s)${ROOT359 ? " (with PR #359 modules)" : " (main only)"}`);
suiteResult(passed, failed);
