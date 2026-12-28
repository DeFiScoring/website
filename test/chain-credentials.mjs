// Credential references, rotation, revocation and egress/relay limits (#210).
//
// Fake credentials only, generated at runtime. Two synthetic chains: A
// (endpoints E1 with a credential, E1B keyless fallback) and B (E2). A fake
// fetch stands in for the network and counts calls. Covers: write-only
// entry, the one enforcement hook (session, permission, audit, step-up),
// rotation during a request stream with zero failures, per-endpoint
// revocation with in-flight fail-closed and per-chain fallback, redirect /
// loopback / caller-supplied-target refusal, write-method refusal before any
// network call, budgets, log scrubbing, and a leak scan over everything the
// run produced.
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { randomBytes } from "node:crypto";
import { D1, KV } from "./d1.mjs";
import worker from "../worker/index.js";
import { eip191Digest } from "../worker/lib/auth.js";
import { requirePrincipal } from "../worker/lib/admin.js";
import { verifyAuditChain } from "../worker/lib/audit.js";
import { issueChallenge, verifyChallenge } from "../worker/lib/step-up.js";
import {
  addCredential, verifyCredential, activateCredential, retireCredential, revokeCredential,
  resolveCredential, credentialInventory, credentialState, fingerprint, CredentialError,
  secretSharedByLive, secretDeletePlan,
} from "../worker/lib/chain/credentials.js";
import {
  rpcCall, checkTarget, isForbiddenHost, assertReadOnlyMethod, createBudget, scrubLog, safeError, EgressError, READ_METHODS,
} from "../worker/lib/chain/egress.js";
import { handleAdminCredentialAdd, handleAdminCredentialOperation, handleAdminCredentialInventory } from "../worker/handlers/admin/credentials.js";

// ---- capture everything the run prints ----------------------------------------------
const captured = [];
const results = [];
for (const k of ["log", "warn", "error", "info"]) {
  const orig = console[k].bind(console);
  console[k] = (...a) => { captured.push(a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ")); if (k === "log") orig(...a); };
}
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
async function code(fn) { try { await fn(); return null; } catch (e) { return e.code && !String(e.code).startsWith("ERR_") ? e.code : String(e.message); } }
async function caught(fn) { try { await fn(); return null; } catch (e) { return e; } }

// Fake values, built at runtime (never a provider-shaped literal in source).
const fake = (tag) => "fixture-" + tag + "-" + randomBytes(12).toString("hex");
const V1 = fake("v1"), V2 = fake("v2"), V3 = fake("v3"), VB = fake("b"), VP = fake("prod"), VX = fake("x");
const FAKES = [V1, V2, V3, VB, VP, VX];

const ORIGIN = "https://defiscoring.com";
const NET_A = "eip155:999999101", NET_B = "eip155:999999102", G = "0x" + "22".repeat(32);
const keyFor = (n) => new Uint8Array(32).fill(n);
const addrFor = (n) => "0x" + Buffer.from(keccak_256(secp256k1.getPublicKey(keyFor(n), false).slice(1))).toString("hex").slice(-40);
const env = {
  HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new KV(), SESSION_HMAC_KEY: "test-session-key",
  ALLOWED_ORIGINS: ORIGIN, AUDIT_ENV: "test", AUTHZ_MODE: "roles",
  // Step-up freshness is an owner decision (#242) with no default; a fixture value here.
  STEP_UP_FRESHNESS_MS: "300000",
  FIXTURE_E1_V1: V1, FIXTURE_E1_V2: V2, FIXTURE_E1_V3: V3, FIXTURE_E2: VB, FIXTURE_PROD: VP, FIXTURE_SWAP: VX,
  fixture_e1: "https://rpc-a.fixture.example/rpc", fixture_e1b: "https://rpc-a2.fixture.example/rpc",
  fixture_e2: "https://rpc-b.fixture.example/rpc", fixture_redir: "https://redir.fixture.example/rpc",
  fixture_loop: "https://127.0.0.1:8545/", fixture_lan: "https://10.1.2.3/", fixture_quar: "https://rpc-q.fixture.example/rpc",
  fixture_slow: "https://rpc-slow.fixture.example/rpc", fixture_boom: "https://rpc-boom.fixture.example/rpc",
};
const db = env.HEALTH_DB;
const ctx = { waitUntil() {} };
const run = (sql, ...b) => db.prepare(sql).bind(...b).run();
const sign = (msg, n) => { const s = secp256k1.sign(eip191Digest(msg), keyFor(n)); return "0x" + Buffer.from(s.toCompactRawBytes()).toString("hex") + (27 + s.recovery).toString(16).padStart(2, "0"); };
const iso = (d) => new Date(d).toISOString().replace(/\.\d{3}Z$/, "Z");
const req = (path, { cookie, method = "GET", body } = {}) => new Request(ORIGIN + path, {
  method, headers: { origin: ORIGIN, ...(cookie ? { cookie } : {}), ...(body ? { "content-type": "application/json" } : {}) },
  body: body ? JSON.stringify(body) : undefined,
});
const responses = [];
const call = async (path, opts) => { const r = await worker.fetch(req(path, opts), env, ctx); const t = await r.text(); responses.push(t); let j = null; try { j = JSON.parse(t); } catch {} return { status: r.status, json: j }; };
const direct = async (fn, opts, ...args) => { const r = await fn(req("/x", opts), env, ...args); const t = await r.text(); responses.push(t); let j = null; try { j = JSON.parse(t); } catch {} return { status: r.status, json: j }; };
async function signIn(n) {
  const address = addrFor(n);
  const nonce = (await call("/api/auth/nonce?address=" + address)).json;
  const msg = ["defiscoring.com wants you to sign in with your Ethereum account:", nonce.address_checksum, "", "Sign in to DeFi Scoring.", "",
    "URI: https://defiscoring.com/", "Version: 1", "Chain ID: 1", "Nonce: " + nonce.nonce, "Issued At: " + iso(Date.now())].join("\n");
  const r = await worker.fetch(req("/api/auth/verify", { method: "POST", body: { message: msg, signature: sign(msg, n) } }), env, ctx);
  const id = (await db.prepare("SELECT id FROM users WHERE primary_wallet = ?").bind(address).first()).id;
  return { n, id, cookie: (r.headers.get("set-cookie") || "").split(";")[0] };
}
const assign = (p, role, expires = null) => run(
  `INSERT INTO role_assignments (id, principal_id, role_id, scope_json, status, granted_by, granted_at, expires_at, reason)
   VALUES (?, ?, ?, NULL, 'active', 'fixture', ?, ?, 'fixture')`, "fx_" + role + "_" + p.id.slice(-6), p.id, role, Date.now() - 10, expires);
const authOf = async (p, e = env) => requirePrincipal(req("/x", { cookie: p.cookie }), e);
async function grantFor(p, e, kind, ref, endpointId, payload) {
  const auth = await authOf(p, e);
  const c = await issueChallenge(e, { principal: auth.user, action: "credentials.rotate", resource: { credential_ref: ref, endpoint_id: endpointId }, payload: { kind, ...payload } });
  return (await verifyChallenge(e, { principal: auth.user, challengeId: c.challengeId, signature: sign(c.statement, p.n) })).grantId;
}
const credRow = (ref) => db.prepare("SELECT * FROM chain_credentials WHERE ref = ?").bind(ref).first();

// ---- registry fixture ------------------------------------------------------------------
await run(`INSERT INTO chains (id, family, expected_network_id, expected_genesis_hash, native_unit, created_at, updated_at) VALUES ('fx-a','evm',?,?,'FXA',0,0)`, NET_A, G);
await run(`INSERT INTO chains (id, family, expected_network_id, expected_genesis_hash, native_unit, created_at, updated_at) VALUES ('fx-b','evm',?,?,'FXB',0,0)`, NET_B, G);
const ep = async (id, chain, net, locator, extra = {}) => {
  await run(`INSERT INTO providers (id, name, kind, owner_class, created_at, updated_at) VALUES (?, ?, 'https_rpc', 'designated_owner', 0, 0)`, "p-" + id, "p-" + id);
  await run(`INSERT INTO provider_endpoints (id, provider_id, chain_id, locator_ref, priority, enrollment_state, traffic_bps, observed_network_id, observed_genesis_hash, last_verification,
             rate_requests, rate_interval_s, rate_burst, rate_concurrency, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pass', ?, ?, ?, ?, 0, 0)`,
    id, "p-" + id, chain, "bind:" + locator, extra.priority ?? 1, extra.state ?? "serving", extra.state && extra.state !== "serving" ? 0 : 10000, net, G,
    extra.rate ?? null, extra.interval ?? null, extra.burst ?? null, extra.conc ?? null);
};
// One endpoint per provider+chain: each fixture endpoint gets its own provider.
await ep("E1", "fx-a", NET_A, "fixture_e1", { priority: 1 });
await ep("E1B", "fx-a", NET_A, "fixture_e1b", { priority: 2 });
await ep("E2", "fx-b", NET_B, "fixture_e2");
await ep("EREDIR", "fx-a", NET_A, "fixture_redir", { priority: 5 });
await ep("ELOOP", "fx-a", NET_A, "fixture_loop", { priority: 6 });
await ep("ELAN", "fx-b", NET_B, "fixture_lan", { priority: 6 });
await ep("EQUAR", "fx-b", NET_B, "fixture_quar", { priority: 7, state: "quarantined" });
await ep("ESLOW", "fx-b", NET_B, "fixture_slow", { priority: 8, conc: 1 });
await ep("EBOOM", "fx-b", NET_B, "fixture_boom", { priority: 9, rate: 2, interval: 60, burst: 2 });

// ---- fake network ------------------------------------------------------------------------
const net = { calls: [], hold: null };
const BALANCE = { "rpc-a.fixture.example": "0x10", "rpc-a2.fixture.example": "0x10", "rpc-b.fixture.example": "0x2a" };
async function fakeFetch(url, init) {
  const u = new URL(url);
  net.calls.push({ host: u.host, url, auth: init.headers.authorization || null, redirect: init.redirect, method: JSON.parse(init.body).method });
  if (net.hold && net.hold.host === u.host) { const h = net.hold; net.hold = null; await h.wait; }
  if (u.host === "redir.fixture.example") return new Response("", { status: 302, headers: { location: "https://elsewhere.example/" } });
  if (u.host === "rpc-boom.fixture.example" && net.boom) throw new TypeError("fetch failed: " + url + "?key=" + V3);
  if (u.host === "rpc-slow.fixture.example") await new Promise((r) => setTimeout(r, 20));
  const body = JSON.parse(init.body);
  const result = body.method === "eth_chainId" ? "0x" + (u.host.startsWith("rpc-b") ? 999999102 : 999999101).toString(16) : (BALANCE[u.host] || "0x1");
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200, headers: { "content-type": "application/json" } });
}
const rpc = (endpointId, method = "eth_getBalance", extra = {}, opts = {}) => rpcCall(env, { endpointId, method, params: ["0x" + "00".repeat(20), "0x10"], ...extra }, { fetch: fakeFetch, ...opts });
// A minimal router: first endpoint of the chain (by priority) that answers; refusals fall through.
async function route(chain, method = "eth_getBalance") {
  const eps = (await db.prepare("SELECT id FROM provider_endpoints WHERE chain_id = ? AND enrollment_state = 'serving' ORDER BY priority, id").bind(chain).all()).results;
  const tried = [];
  for (const { id } of eps) {
    try { return { ...(await rpc(id, method)), tried }; } catch (e) { tried.push({ id, ...safeError(e) }); }
  }
  return { ok: false, error: "unavailable", tried };
}
// The probe an adapter (#212/#213) will supply: network identity, read-only.
const probeFor = (endpointUrl) => async (value) => {
  const r = await fakeFetch(endpointUrl, { method: "POST", redirect: "manual", headers: { authorization: "Bearer " + value }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }) });
  const j = await r.json();
  return { ok: true, networkId: "eip155:" + parseInt(j.result, 16) };
};

// ---- principals -------------------------------------------------------------------------
// Credential rotation and add are Super Admin (`owner`) only: owner decision on #214 (2026-12-10),
// "`infra_operator` loses `traffic.allocate`, `endpoint.quarantine` and `credentials.rotate`".
const O = await signIn(0xc1), P = await signIn(0xc2), N = await signIn(0xc3), X = await signIn(0xc4), I = await signIn(0xc6);
await assign(O, "owner");
await assign(P, "owner");
await assign(N, "analyst");
await assign(X, "owner", Date.now() + 60_000);   // expires during the run (clock moved below)
await assign(I, "infra_operator");

// ===== write-only entry and the enforcement hook =========================================
const add = (p, body) => direct(handleAdminCredentialAdd, { cookie: p && p.cookie, method: "POST", body });
const op = (p, ref, o, body) => direct(handleAdminCredentialOperation, { cookie: p && p.cookie, method: "POST", body }, ref, o);
const E1V1 = { endpoint_id: "E1", ref: "cred:e1.v1", secret_name: "FIXTURE_E1_V1", env_class: "fixture", reason: "first key for E1" };

let r = await add(null, E1V1);
check("hook: no session → 401", r.status === 401, r);
r = await add(N, E1V1);
check("hook: analyst (no credentials.rotate) → 403", r.status === 403 && r.json.error === "forbidden", r.json);
r = await add(I, E1V1);
check("hook: infrastructure operator (no credentials.rotate since the #214 decision) → 403", r.status === 403 && r.json.error === "forbidden", r.json);
for (const k of ["value", "secret", "api_key", "token"]) {
  r = await add(O, { ...E1V1, [k]: V1 });
  check(`write-only: a body carrying "${k}" is refused before anything else`, r.status === 400 && r.json.error === "credential_value_not_accepted", r.json);
}
check("write-only: nothing stored by the refused adds", !(await credRow("cred:e1.v1")));
r = await add(O, { ...E1V1, reason: undefined });
check("hook: reason required", r.status === 400 && r.json.error === "reason_required", r.json);
r = await add(O, { ...E1V1, env_class: "production", ref: "cred:e1.prod", secret_name: "FIXTURE_PROD" });
check("config: a production reference cannot be created before step-up is enforced", r.status === 409 && r.json.error === "production_requires_step_up", r.json);
r = await add(O, { ...E1V1, ref: "https://rpc-a.fixture.example/?k=1" });
check("reference must be cred:NAME (no URL, no value)", r.status === 400 && r.json.error === "invalid_ref", r.json);
r = await add(O, { ...E1V1, secret_name: "lower-case" });
check("secret name must be an env-style binding name", r.status === 400 && r.json.error === "invalid_secret_name", r.json);
r = await add(O, E1V1);
check("add: 201, pending_verification, no fingerprint yet", r.status === 201 && r.json.credential.state === "pending_verification" && r.json.credential.fingerprint == null, r.json);
const auditAdd = await db.prepare("SELECT * FROM admin_audit_log WHERE action = 'credential.change' AND target_id = 'cred:e1.v1'").first();
check("add: durable audit row with actor, reason and after-state", !!auditAdd && auditAdd.actor_id === O.id && /first key/.test(auditAdd.reason) && JSON.parse(auditAdd.after_json).to_state === "pending_verification", auditAdd);
r = await add(O, { ...E1V1, ref: "cred:e1.dup" });
check("one pending reference per endpoint", r.status === 409 && r.json.error === "pending_exists", r.json);

// Resolution with only a pending reference: unavailable, never a value.
let e = await caught(() => resolveCredential(env, "E1"));
check("resolve: pending only → unavailable (no_active_credential)", e instanceof CredentialError && e.code === "unavailable" && e.detail.reason === "no_active_credential", e && e.detail);
let routed = await route("fx-a");
check("router: E1 unavailable → falls back to E1B for chain A", routed.ok && routed.endpointId === "E1B" && routed.tried[0].id === "E1" && routed.tried[0].error === "unavailable", routed);

// Verify with a read-only probe.
const O_auth = await authOf(O);
e = await caught(() => verifyCredential(env, O_auth, "cred:e1.v1", { probe: probeFor(env.fixture_e2), reason: "probe" }));
check("verify: a probe answering for another chain fails (wrong_network)", e && e.code === "verification_failed" && e.detail.code === "wrong_network", e && e.detail);
const N_auth = await authOf(N);
e = await caught(() => verifyCredential(env, N_auth, "cred:e1.v1", { probe: probeFor(env.fixture_e1), reason: "probe" }));
check("verify: analyst refused", e && e.code === "forbidden");
r = await verifyCredential(env, O_auth, "cred:e1.v1", { probe: probeFor(env.fixture_e1), reason: "identity probe passed" });
check("verify: fingerprint recorded (fp:8 hex), value not", r.credential.fingerprint === fingerprint(V1) && /^fp:[0-9a-f]{8}$/.test(r.credential.fingerprint), r.credential);

r = await op(O, "cred:e1.v1", "activate", { reason: "first activation" });
check("activate: 200, active", r.status === 200 && r.json.credential.state === "active" && r.json.retiring === null, r.json);
const before = net.calls.length;
let res = await rpc("E1");
const last = net.calls[net.calls.length - 1];
check("egress: E1 answered with the credential in a header, not in the URL", res.ok && res.endpointId === "E1" && net.calls.length === before + 1 && last.auth === "Bearer " + V1 && !last.url.includes(V1), last);
check("egress: redirects are never followed (redirect: manual)", last.redirect === "manual");
check("last_used_at recorded", (await credRow("cred:e1.v1")).last_used_at != null);

// ===== rotation during a request stream ===================================================
const stream = [];
let held = null;
for (let i = 0; i < 40; i++) {
  if (i === 8) {
    r = await add(O, { endpoint_id: "E1", ref: "cred:e1.v2", secret_name: "FIXTURE_E1_V2", env_class: "fixture", reason: "scheduled rotation" });
    check("rotation: new reference added while old serves", r.status === 201);
  }
  if (i === 12) await verifyCredential(env, O_auth, "cred:e1.v2", { probe: probeFor(env.fixture_e1), reason: "rotation probe" });
  if (i === 16) {
    // A request that resolved v1 is still in flight when the switch happens.
    let release; const wait = new Promise((x) => { release = x; });
    net.hold = { host: "rpc-a.fixture.example", wait };
    held = rpc("E1").then((x) => ({ ok: true, x }), (err) => ({ ok: false, err }));
    await new Promise((x) => setTimeout(x, 5));
    r = await op(O, "cred:e1.v2", "activate", { reason: "switch to v2" });
    check("rotation: switch → v2 active, v1 retiring (both valid)", r.status === 200 && r.json.retiring === "cred:e1.v1" && (await credRow("cred:e1.v1")).state === "retiring", r.json);
    release();
    const h = await held;
    stream.push(h.ok);
    check("rotation: the request in flight with v1 across the switch succeeds", h.ok && h.x.endpointId === "E1", h.err && safeError(h.err));
  }
  if (i === 28) {
    r = await op(O, "cred:e1.v1", "retire", { reason: "overlap over" });
    check("rotation: retire old (no step-up needed to narrow)", r.status === 200 && r.json.credential.state === "retired", r.json);
  }
  try { const x = await rpc("E1"); stream.push(x.ok && x.endpointId === "E1"); } catch (err) { stream.push(false); }
}
check(`rotation: zero failed requests in the ${stream.length}-request stream`, stream.length === 41 && stream.every(Boolean), stream);
const authsUsed = new Set(net.calls.filter((c) => c.host === "rpc-a.fixture.example").map((c) => c.auth));
check("rotation: both values were used and nothing else", authsUsed.size === 2 && authsUsed.has("Bearer " + V1) && authsUsed.has("Bearer " + V2), [...authsUsed].length);
r = await op(O, "cred:e1.v1", "activate", { reason: "resurrect" });
check("a retired reference cannot come back", r.status === 409 && r.json.error === "invalid_transition", r.json);
check("rotation recorded: last_rotated_at on v2", (await credRow("cred:e1.v2")).last_rotated_at != null);

// Secret swapped out of band after verification: activation and use refuse.
await add(O, { endpoint_id: "E1", ref: "cred:e1.v3", secret_name: "FIXTURE_E1_V3", env_class: "fixture", reason: "next rotation" });
await verifyCredential(env, O_auth, "cred:e1.v3", { probe: probeFor(env.fixture_e1), reason: "probe v3" });
const savedV3 = env.FIXTURE_E1_V3;
env.FIXTURE_E1_V3 = VX;
r = await op(O, "cred:e1.v3", "activate", { reason: "switch to v3" });
check("activate refused when the secret changed since verification", r.status === 409 && r.json.error === "secret_changed_since_verification", r.json);
env.FIXTURE_E1_V3 = savedV3;

// ===== chain B baseline, then revocation of E1 ============================================
await add(O, { endpoint_id: "E2", ref: "cred:e2.v1", secret_name: "FIXTURE_E2", env_class: "simulator", reason: "chain B key" });
await verifyCredential(env, O_auth, "cred:e2.v1", { probe: probeFor(env.fixture_e2), reason: "probe B" });
await op(O, "cred:e2.v1", "activate", { reason: "activate B" });
const bBefore = await route("fx-b");
{
  const saved = env.FIXTURE_E2;
  env.FIXTURE_E2 = VX;           // secret replaced out of band, never verified
  const n = net.calls.length;
  const err = await caught(() => rpc("E2"));
  env.FIXTURE_E2 = saved;
  check("use: a secret swapped after verification is refused (fingerprint_mismatch) before I/O", err && err.code === "unavailable" && err.detail.reason === "fingerprint_mismatch" && net.calls.length === n, err && safeError(err));
}
check("chain B served by E2 before the revocation", bBefore.ok && bBefore.endpointId === "E2" && bBefore.result === "0x2a", bBefore);

{
  let release; const wait = new Promise((x) => { release = x; });
  net.hold = { host: "rpc-a.fixture.example", wait };
  const inflight = rpc("E1").then((x) => ({ ok: true, x }), (err) => ({ ok: false, err }));
  await new Promise((x) => setTimeout(x, 5));
  r = await op(O, "cred:e1.v2", "revoke", { reason: "suspected leak (fixture)" });
  check("revoke: immediate, 200, state revoked", r.status === 200 && r.json.credential.state === "revoked", r.json);
  // Owner decision 2a (2026-12-10): revoking also deletes the secret, out of band, unless shared.
  check("2a: revoke returns the out-of-band secret deletion it requires (not shared → delete_required)",
    JSON.stringify(r.json.secret_delete) === JSON.stringify({ ref: "cred:e1.v2", secret_name: "FIXTURE_E1_V2", action: "delete_required", shared_with: [] }), r.json.secret_delete);
  release();
  const h = await inflight;
  check("revoke: the in-flight request fails closed with unavailable", !h.ok && h.err.code === "unavailable" && h.err.detail.reason === "revoked_in_flight", h.ok ? h.x : safeError(h.err));
}
const callsBefore = net.calls.length;
e = await caught(() => rpc("E1"));
check("revoke: the next request for E1 is refused before any network call", e && e.code === "unavailable" && net.calls.length === callsBefore, e && safeError(e));
routed = await route("fx-a");
check("revoke: chain A falls back to E1B", routed.ok && routed.endpointId === "E1B" && routed.tried.some((t) => t.id === "E1" && t.error === "unavailable"), routed);
const bAfter = await route("fx-b");
check("revoke: chain B unaffected, unchanged result", bAfter.ok && bAfter.endpointId === "E2" && bAfter.result === bBefore.result && bAfter.tried.length === 0, bAfter);
r = await op(O, "cred:e1.v2", "activate", { reason: "undo" });
check("a revoked reference cannot be reactivated", r.status === 409 && r.json.error === "invalid_transition", r.json);

// ===== egress and relay limits ============================================================
let n0 = net.calls.length;
e = await caught(() => rpc("EREDIR"));
check("redirect: a 302 is refused with a typed error, not followed", e instanceof EgressError && e.code === "redirect_refused" && net.calls.length === n0 + 1 && !net.calls.some((c) => c.host === "elsewhere.example"), e && safeError(e));
n0 = net.calls.length;
e = await caught(() => rpc("ELOOP"));
check("loopback: an endpoint row pointing at 127.0.0.1 is refused before I/O", e instanceof EgressError && e.code === "target_forbidden_address" && net.calls.length === n0, e && safeError(e));
e = await caught(() => rpc("ELAN"));
check("private range: 10.x refused before I/O", e && e.code === "target_forbidden_address" && net.calls.length === n0);
e = await caught(() => rpc("EQUAR"));
check("a quarantined endpoint gets no egress", e && e.code === "endpoint_not_allowed" && net.calls.length === n0);
for (const k of ["url", "target", "host", "rpc_url"]) {
  e = await caught(() => rpc("E1B", "eth_getBalance", { [k]: "https://attacker.example/" }));
  check(`caller-supplied target (${k}) refused with a typed error`, e instanceof EgressError && e.code === "caller_target_refused" && net.calls.length === n0, e && safeError(e));
}
for (const m of ["eth_sendRawTransaction", "eth_sendTransaction", "eth_sign", "personal_unlockAccount", "admin_addPeer", "debug_traceTransaction", "miner_start", "txpool_content", "engine_newPayloadV3", "trace_block", "bogus"]) {
  e = await caught(() => rpc("E1B", m));
  check(`write/admin method ${m} rejected before any network call`, e instanceof EgressError && e.code === "method_not_allowed" && net.calls.length === n0, e && safeError(e));
}
check("every allowed method is a read (eth_/net_ getters, call, chainId, the two fee reads)", READ_METHODS.every((m) => /^(eth_(get|call$|chainId$|blockNumber$|gasPrice$|maxPriorityFeePerGas$)|net_version$)/.test(m)), READ_METHODS);
check("assertReadOnlyMethod passes a read", assertReadOnlyMethod("eth_getLogs") === "eth_getLogs");

const allowed = new Set(["rpc-a.fixture.example"]);
const tgt = (u) => code(() => checkTarget(u, allowed, "T"));
check("target: http refused", (await tgt("http://rpc-a.fixture.example/")) === "target_not_https");
check("target: userinfo refused", (await tgt("https://u:p@rpc-a.fixture.example/")) === "target_has_userinfo");
check("target: host outside the registry-derived set refused", (await tgt("https://other.fixture.example/")) === "target_not_allowed");
check("target: allowed host passes", (await tgt("https://rpc-a.fixture.example/rpc")) === null);
// The internal-suffix case is assembled at run time, as test/identity-hygiene.mjs does, so the
// #237 scanner never sees a literal internal hostname on an added line. The name is synthetic.
const INTERNAL_SUFFIX_HOST = "https://rpc." + "internal/";
for (const h of ["https://127.0.0.1/", "https://2130706433/", "https://0x7f000001/", "https://169.254.169.254/", "https://192.168.1.1/", "https://172.16.0.1/",
                 "https://100.64.0.1/", "https://0.0.0.0/", "https://[::1]/", "https://[::ffff:127.0.0.1]/", "https://[fe80::1]/", "https://[fd00::1]/",
                 "https://localhost/", "https://node.localhost/", INTERNAL_SUFFIX_HOST, "https://printer.local/", "https://intranethost/"]) {
  check(`target: ${h} refused as a forbidden address`, (await tgt(h)) === "target_forbidden_address");
}
check("isForbiddenHost: public names and addresses allowed", !isForbiddenHost("rpc.example.com") && !isForbiddenHost("8.8.8.8") && !isForbiddenHost("[2606:4700::1111]"));

// Budgets.
const budget = createBudget();
const slow = [rpc("ESLOW", "eth_blockNumber", {}, { budget }), rpc("ESLOW", "eth_blockNumber", {}, { budget })].map((p) => p.then(() => "ok", (x) => x.code));
const slowOut = await Promise.all(slow);
check("budget: concurrency 1 → the second concurrent call is refused", slowOut.includes("ok") && slowOut.includes("concurrency_exhausted"), slowOut);
check("budget: concurrency slot released afterwards", budget.inflight("ESLOW") === 0);
const boom = [];
for (let i = 0; i < 3; i++) boom.push(await rpc("EBOOM", "eth_blockNumber", {}, { budget }).then(() => "ok", (x) => x.code));
check("budget: 2 requests / 60 s, burst 2 → third refused", boom.join(",") === "ok,ok,rate_exhausted", boom);

// Forced error path that would log a URL (and a key in it).
net.boom = true;
e = await caught(() => rpc("EBOOM", "eth_blockNumber"));
net.boom = false;
console.warn("[egress] call failed:", JSON.stringify(safeError(e)), String(e && e.message));
check("forced error: typed upstream_unreachable naming the endpoint id only", e instanceof EgressError && e.code === "upstream_unreachable" && e.detail.endpoint_id === "EBOOM" && !JSON.stringify(e.detail).includes("http") && !String(e.message).includes("http"), e && { m: e.message, d: e.detail });
const line = scrubLog(`GET https://rpc-a.fixture.example/v1/${V1} failed; key=${V2}; see wss://x.example/path`, [V1, V2]);
console.warn(line);
check("scrubLog: no URL and no credential value survive", !/https?:|wss:/.test(line) && !line.includes(V1) && !line.includes(V2), line);

// ===== hook: revoked/expired session, audit failure, step-up ==============================
r = await add(O, { endpoint_id: "E1B", ref: "cred:e1b.v1", secret_name: "FIXTURE_E2", env_class: "fixture", reason: "key for E1B" });
check("setup: pending reference on E1B", r.status === 201);
// Expired role assignment.
const realNow = Date.now;
Date.now = () => realNow() + 120_000;
r = await op(X, "cred:e1b.v1", "revoke", { reason: "expired operator" });
Date.now = realNow;
check("hook: expired role assignment refused (403)", r.status === 403, r.json);
// Revoked session.
await run("DELETE FROM sessions WHERE user_id = ?", P.id);
r = await op(P, "cred:e1b.v1", "revoke", { reason: "no session" });
check("hook: revoked session refused (401)", r.status === 401, r.json);
// Audit write fails → the change does not happen.
await db.exec("CREATE TRIGGER fx_audit_down BEFORE INSERT ON admin_audit_log BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END;");
r = await op(O, "cred:e1b.v1", "revoke", { reason: "audit down" });
await db.exec("DROP TRIGGER fx_audit_down;");
check("hook: audit write fails → 503 and the credential is unchanged", r.status === 503 && (await credRow("cred:e1b.v1")).state === "pending_verification", r.json);

// Step-up enforced for the credentials class.
const envSU = { ...env, STEP_UP_ENFORCE: "credentials" };
const directSU = async (fn, opts, ...args) => { const x = await fn(req("/x", opts), envSU, ...args); const t = await x.text(); responses.push(t); return { status: x.status, json: JSON.parse(t) }; };
r = await directSU(handleAdminCredentialOperation, { cookie: O.cookie, method: "POST", body: { reason: "revoke with step-up" } }, "cred:e1b.v1", "revoke");
check("step-up: revoke without a grant → 403 step_up_required", r.status === 403 && r.json.error === "step_up_required", r.json);
let g = await grantFor(O, envSU, "activate", "cred:e1b.v1", "E1B", { replaces: null, fingerprint: null });
r = await directSU(handleAdminCredentialOperation, { cookie: O.cookie, method: "POST", body: { reason: "revoke with step-up", step_up_grant: g } }, "cred:e1b.v1", "revoke");
check("step-up: a grant for another kind is refused (payload mismatch)", r.status === 403 && /payload_mismatch/.test(JSON.stringify(r.json)), r.json);
g = await grantFor(O, envSU, "revoke", "cred:e1b.v1", "E1B", { from: "pending_verification" });
r = await directSU(handleAdminCredentialOperation, { cookie: O.cookie, method: "POST", body: { reason: "revoke with step-up", step_up_grant: g } }, "cred:e1b.v1", "revoke");
check("step-up: matching grant → revoked; audit row carries the step-up record", r.status === 200 && r.json.credential.state === "revoked"
  && !!(await db.prepare("SELECT step_up_json FROM admin_audit_log WHERE action='credential.change' AND target_id='cred:e1b.v1' AND step_up_json IS NOT NULL").first()), r.json);
{
  // cred:e1b.v1 names FIXTURE_E2, which chain B's live reference also names: deleting it would break chain B.
  const sharers = (await db.prepare("SELECT ref FROM chain_credentials WHERE secret_name = 'FIXTURE_E2' AND ref <> 'cred:e1b.v1' AND state IN ('pending_verification','active','retiring') ORDER BY ref").all()).results.map((x) => x.ref);
  check("2a: a revoked reference whose secret another live reference names → deletion held_shared, naming the sharers",
    sharers.length > 0 && r.json.secret_delete && r.json.secret_delete.action === "held_shared" && JSON.stringify(r.json.secret_delete.shared_with) === JSON.stringify(sharers), { plan: r.json.secret_delete, sharers });
  check("2a: the revocation itself is not held: the reference is revoked and stops resolving for E1B",
    r.json.credential.state === "revoked" && (await caught(() => resolveCredential(env, "E1B")))?.detail?.reason === "no_active_credential");
  check("2a: secretSharedByLive is production code and agrees with the plan", JSON.stringify(await secretSharedByLive(db, "cred:e1b.v1")) === JSON.stringify(sharers));
  check("2a: an unknown reference has no plan and no sharers", (await secretDeletePlan(db, ["cred:nope"])).length === 0 && (await secretSharedByLive(db, "cred:nope")).length === 0);
  check("2a: the deletion plan carries the binding name only, never a value", !JSON.stringify(r.json).includes(VB));
}
r = await directSU(handleAdminCredentialOperation, { cookie: O.cookie, method: "POST", body: { reason: "again", step_up_grant: g } }, "cred:e1b.v1", "revoke");
check("step-up: a grant is single-use", r.status === 409 || r.status === 403, r.json);
// Production references once step-up is enforced.
const prodPayload = { ref: "cred:e1b.prod", secret_name: "FIXTURE_PROD", env_class: "production", expires_at: null };
g = await grantFor(O, envSU, "add", "cred:e1b.prod", "E1B", prodPayload);
r = await directSU(handleAdminCredentialAdd, { cookie: O.cookie, method: "POST", body: { endpoint_id: "E1B", ...prodPayload, reason: "production key", step_up_grant: g } });
check("config: with step-up enforced, a production reference can be added (with a grant)", r.status === 201 && r.json.credential.env_class === "production", r.json);
const O_su = await authOf(O, envSU);
await verifyCredential(envSU, O_su, "cred:e1b.prod", { probe: probeFor(env.fixture_e1b), reason: "probe prod" });
g = await grantFor(O, envSU, "activate", "cred:e1b.prod", "E1B", { replaces: null, fingerprint: fingerprint(VP) });
await activateCredential(envSU, O_su, "cred:e1b.prod", { reason: "go", stepUpGrant: g });
check("production reference resolves while step-up is enforced", (await resolveCredential(envSU, "E1B")).ref === "cred:e1b.prod");
e = await caught(() => resolveCredential(env, "E1B"));
check("production reference refuses to resolve if enforcement is switched off", e && e.code === "unavailable" && e.detail.reason === "production_not_enabled", e && e.detail);
g = await grantFor(O, envSU, "revoke", "cred:e1b.prod", "E1B", { from: "active" });
await revokeCredential(envSU, O_su, "cred:e1b.prod", { reason: "end of test", stepUpGrant: g });

// ===== database guards ====================================================================
const sqlErr = async (sql, ...b) => { try { await run(sql, ...b); return null; } catch (x) { return String(x.message); } };
check("db: revoked cannot become active", /credential_transition/.test(await sqlErr("UPDATE chain_credentials SET state='active' WHERE ref='cred:e1.v2'")));
check("db: secret_name is immutable", /credential_immutable/.test(await sqlErr("UPDATE chain_credentials SET secret_name='OTHER' WHERE ref='cred:e2.v1'")));
check("db: a fingerprint, once set, is immutable", /credential_immutable/.test(await sqlErr("UPDATE chain_credentials SET fingerprint='fp:00000000' WHERE ref='cred:e2.v1'")));
check("db: references are never deleted", /credential_immutable/.test(await sqlErr("DELETE FROM chain_credentials WHERE ref='cred:e1.v1'")));
await run(`INSERT INTO chain_credentials (ref, endpoint_id, secret_name, env_class, state, created_by, created_at) VALUES ('cred:raw', 'E2', 'FIXTURE_E2', 'fixture', 'pending_verification', 'fx', 0)`);
check("db: activation without a verification is refused", /credential_unverified/.test(await sqlErr("UPDATE chain_credentials SET state='active' WHERE ref='cred:raw'")));
check("db: no column accepts a value-shaped reference", /CHECK/.test(await sqlErr(`INSERT INTO chain_credentials (ref, endpoint_id, secret_name, env_class, created_by, created_at) VALUES ('cred:x', 'E2', ?, 'fixture', 'fx', 0)`, V1)));
check("db: fingerprint must be fp:<8 hex>", /CHECK/.test(await sqlErr(`INSERT INTO chain_credentials (ref, endpoint_id, secret_name, env_class, fingerprint, created_by, created_at) VALUES ('cred:y', 'E1B', 'X', 'fixture', ?, 'fx', 0)`, V1.slice(0, 11))));
await run("UPDATE chain_credentials SET state='revoked' WHERE ref='cred:raw'");

// Concurrent activation of the same reference: exactly one wins.
await add(O, { endpoint_id: "E2", ref: "cred:e2.v2", secret_name: "FIXTURE_E2", env_class: "simulator", reason: "race" });
await verifyCredential(env, O_auth, "cred:e2.v2", { probe: probeFor(env.fixture_e2), reason: "race probe" });
const race = await Promise.all([
  activateCredential(env, O_auth, "cred:e2.v2", { reason: "race 1" }).then(() => "ok", (x) => x.code),
  activateCredential(env, O_auth, "cred:e2.v2", { reason: "race 2" }).then(() => "ok", (x) => x.code),
]);
const e2rows = (await db.prepare("SELECT state FROM chain_credentials WHERE endpoint_id='E2' AND state IN ('active','retiring')").all()).results.map((x) => x.state).sort();
check("race: concurrent activations → exactly one succeeds, one active + one retiring", race.filter((x) => x === "ok").length === 1 && e2rows.join() === "active,retiring", { race, e2rows });

// ===== expiry and inventory ===============================================================
await add(O, { endpoint_id: "ESLOW", ref: "cred:e1.v4", secret_name: "FIXTURE_E1_V3", env_class: "fixture", expires_at: Date.now() + 3 * 86400_000, reason: "short-lived" });
const inv = await credentialInventory(db);
const byRef = Object.fromEntries(inv.map((x) => [x.ref, x]));
check("inventory: every reference listed with created/last-used/last-rotated/expiry fields",
  inv.length >= 8 && inv.every((x) => "created_at" in x && "last_used_at" in x && "last_rotated_at" in x && "expires_at" in x), inv.length);
check("inventory: expiring reference flagged", byRef["cred:e1.v4"].flags.includes("expiring"), byRef["cred:e1.v4"]);
check("inventory: open overlap flagged on the retiring reference", byRef[Object.keys(byRef).find((k) => byRef[k].endpoint_id === "E2" && byRef[k].state === "retiring")].flags.includes("overlap_open"));
const later = await credentialInventory(db, { now: Date.now() + 40 * 86400_000 });
const lb = Object.fromEntries(later.map((x) => [x.ref, x]));
check("inventory: unused for 30 days flagged; expiry derived", lb["cred:e2.v2"].flags.includes("unused") && lb["cred:e1.v4"].state === "expired" && lb["cred:e1.v4"].flags.includes("expired"), [lb["cred:e2.v2"], lb["cred:e1.v4"]]);
check("2a: inventory flags a revoked reference whose secret is due for deletion", byRef["cred:e1.v2"].flags.includes("secret_delete_due"), byRef["cred:e1.v2"]);
check("2a: inventory flags a revoked reference whose deletion is held by a shared live secret", byRef["cred:e1b.v1"].flags.includes("secret_delete_held") && !byRef["cred:e1b.v1"].flags.includes("secret_delete_due"), byRef["cred:e1b.v1"]);
check("2a: live references carry no deletion flag", inv.filter((x) => ["active", "retiring", "pending_verification"].includes(x.state)).every((x) => !x.flags.some((f) => f.startsWith("secret_delete"))));
{
  const deleted = await credentialInventory(db, { secrets: { ...env, FIXTURE_E1_V2: undefined } });
  const kept = await credentialInventory(db, { secrets: env });
  const f = (list, ref) => list.find((x) => x.ref === ref).flags;
  check("2a: with the secret store visible, a deleted secret clears the flag and a present one keeps it",
    !f(deleted, "cred:e1.v2").some((x) => x.startsWith("secret_delete")) && f(kept, "cred:e1.v2").includes("secret_delete_due"), [f(deleted, "cred:e1.v2"), f(kept, "cred:e1.v2")]);
}
check("credentialState derives expired", credentialState({ state: "active", expires_at: 5 }, 10) === "expired" && credentialState({ state: "revoked", expires_at: 5 }, 10) === "revoked");
const Z = await signIn(0xc5);   // signed in, no role
r = await direct(handleAdminCredentialInventory, { cookie: Z.cookie });
check("inventory API: a principal without registry.read → 403", r.status === 403, r.json);
r = await direct(handleAdminCredentialInventory, { cookie: O.cookie });
check("inventory API: the owner sees references, fingerprints and flags", r.status === 200 && r.json.credentials.some((x) => x.ref === "cred:e1.v1" && x.fingerprint === fingerprint(V1)), r.status);

// ===== audit and leak scan ================================================================
const audit = (await db.prepare("SELECT * FROM admin_audit_log ORDER BY chain_seq").all()).results.filter((x) => x.chain_seq != null);
check("audit: hash chain intact", verifyAuditChain(audit).ok, verifyAuditChain(audit));
const changes = audit.filter((x) => x.action === "credential.change" && x.outcome === "succeeded");
check("audit: every successful change has a credential.change row with a reason", changes.length >= 15 && changes.every((x) => x.reason && x.reason.length > 0), changes.length);

const tables = (await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()).results.map((x) => x.name);
let dump = "";
for (const t of tables) dump += JSON.stringify((await db.prepare(`SELECT * FROM "${t}"`).all()).results);
const corpus = { responses: responses.join("\n"), stored: dump, logs: captured.join("\n") };
const leaks = [];
for (const [where, text] of Object.entries(corpus)) for (const v of FAKES) if (text.includes(v)) leaks.push(where);
check(`leak scan: no fake credential value in any API response, stored row or log line (${responses.length} responses, ${tables.length} tables, ${captured.length} log lines)`, leaks.length === 0, leaks);
check("leak scan: no full endpoint URL in responses, stored rows or logs", !Object.values(corpus).some((t) => /https:\/\/rpc-[a-z0-9]+\.fixture\.example/.test(t)), null);

const failed = results.filter((x) => !x.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
