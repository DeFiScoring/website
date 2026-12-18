// Control-plane adversarial and concurrency checks (DFS-20261218-S24).
//
// Closes the defects S12 recorded on #359 in
// docs/verification/2026-12-16-security-authz.md (#944):
//
//   A  criteria 42/48  node operation names resolve only as own keys, and the
//                      handler authorizes the operation before it reads the
//                      body or dispatches (#214, #244)
//   B  criteria 40/43  a revoked secret cannot return under a new reference,
//                      by name or by value (#210)
//   C  criterion 44    routing changes need `routing.publish` for the scope,
//                      and approve/apply a step-up grant bound to the exact
//                      revision, consumed in the same batch (#258, #242)
//   D  criteria 42/47  retirement is terminal in the registry, and a restore
//                      re-applies audited retirements and quarantines
//                      (#257, #259)
//
// Offline. Synthetic chain, endpoints and principals; generated test keys;
// fake secret values built at runtime and never printed. No route, binding,
// migration slot or live infrastructure is touched.
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { D1, KV } from "./d1.mjs";
import { eip191Digest } from "../worker/lib/auth.js";
import { verifyAuditChain } from "../worker/lib/audit.js";
import { issueChallenge, verifyChallenge } from "../worker/lib/step-up.js";
import { loadRegistry, candidates, updateEndpoint } from "../worker/lib/provider-registry.js";
import {
  NODE_OPERATIONS, applyNodeOperation, isNodeOperation, nodeOperationPermission, TRANSITIONS,
  quarantine, retire, startVerification, workflowState,
} from "../worker/lib/chain/enrollment.js";
import { addCredential, verifyCredential, activateCredential, revokeCredential } from "../worker/lib/chain/credentials.js";
import {
  routingAdmin, routingResource, ROUTING_PERMISSION, RoutingError, getRevision, loadActive, propose as rawPropose,
} from "../worker/lib/chain/routing-policy.js";
import { runRestoreGuards } from "../worker/lib/restore-guard.js";
import { handleAdminNodeTransition } from "../worker/handlers/admin/nodes.js";
import worker from "../worker/index.js";

globalThis.fetch = async () => { throw new Error("network disabled"); };

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
async function code(fn) {
  try { await fn(); return null; } catch (e) { return e && e.code && !String(e.code).startsWith("ERR_") ? e.code : "throw:" + (e && e.message); }
}

// ---- principals (roles mode) --------------------------------------------------------
const keyFor = (n) => new Uint8Array(32).fill(n);
const addrFor = (n) => "0x" + Buffer.from(keccak_256(secp256k1.getPublicKey(keyFor(n), false).slice(1))).toString("hex").slice(-40);
const sign = (msg, n) => { const s = secp256k1.sign(eip191Digest(msg), keyFor(n)); return "0x" + Buffer.from(s.toCompactRawBytes()).toString("hex") + (27 + s.recovery).toString(16).padStart(2, "0"); };
const A = (role, scope = null) => ({ role_id: role, status: "active", expires_at: null, scope_json: scope ? JSON.stringify(scope) : null });
const who = (n, id, roles, mode = "roles") => ({ n, user: { id, primary_wallet: addrFor(n) }, principal: { id, is_admin: 0, assignments: roles }, mode });
const OWNER_P = who(0x51, "u_owner_p", [A("owner")]);
const OWNER_Q = who(0x52, "u_owner_q", [A("owner")]);
const INFRA = who(0x53, "u_infra", [A("infra_operator")]);
const ANALYST = who(0x54, "u_analyst", [A("analyst")]);
const AUDITOR = who(0x55, "u_auditor", [A("auditor")]);
const PUBLISHER = who(0x56, "u_publisher", [A("model_publisher")]);
const STEWARD = who(0x57, "u_steward", [A("data_steward")]);
const NOROLE = who(0x58, "u_norole", []);
// An owner scoped to another chain, and a legacy flag holder.
const OWNER_OTHER_CHAIN = who(0x59, "u_owner_scoped", [A("owner", { chain_id: "fixture-other" })]);
const LEGACY_ADMIN = { ...who(0x5a, "u_legacy", []), principal: { id: "u_legacy", is_admin: 1, assignments: [] }, mode: "legacy" };

const G = "0x" + "11".repeat(32), NET = "eip155:999999241";
async function seedChain(db, endpoints) {
  const run = (sql, ...b) => db.prepare(sql).bind(...b).run();
  await run(`INSERT INTO chains (id, family, expected_network_id, expected_genesis_hash, native_unit, created_at, updated_at) VALUES ('fixture-evm','evm',?,?,'FIX',0,0)`, NET, G);
  for (const [id, dom] of endpoints) {
    await run(`INSERT INTO providers (id, name, kind, owner_class, created_at, updated_at) VALUES (?, ?, 'https_rpc', 'designated_owner', 0, 0)`, "p-" + id, "p-" + id);
    await run(`INSERT INTO provider_endpoints (id, provider_id, chain_id, priority, enrollment_state, traffic_bps, observed_network_id, observed_genesis_hash, last_verification, region, locator_ref, created_at, updated_at)
               VALUES (?, ?, 'fixture-evm', 10, 'serving', 2500, ?, ?, 'pass', ?, ?, 0, 0)`, id, "p-" + id, NET, G, dom, "bind:fixture_" + id.toLowerCase());
    await run(`INSERT INTO provider_endpoint_capabilities (endpoint_id, capability, state) VALUES (?, 'state_at_block', 'verified')`, id);
  }
}

// =====================================================================================
// A. Node operation lookup and pre-dispatch authorization (criteria 42/48)
// =====================================================================================
{
  const INHERITED = ["constructor", "toString", "valueOf", "hasOwnProperty", "__proto__", "__defineGetter__", "isPrototypeOf", "toLocaleString"];
  check("A: operation table has no prototype", Object.getPrototypeOf(NODE_OPERATIONS) === null);
  check("A: every exposed operation resolves and maps to a TRANSITIONS permission",
    Object.keys(NODE_OPERATIONS).every((op) => isNodeOperation(op) && typeof nodeOperationPermission(op) === "string"
      && Object.values(TRANSITIONS).some((t) => t.permission === nodeOperationPermission(op))));
  const bad = [];
  for (const op of [...INHERITED, "", "RETIRE", "retire ", null, undefined, 1, {}, ["retire"]]) {
    if (isNodeOperation(op) || nodeOperationPermission(op) !== null) bad.push(String(op));
    const c = await code(() => applyNodeOperation({ HEALTH_DB: null, SECRET_SHAPED: "must-not-leak" }, OWNER_P, "E", op, {}));
    if (c !== "unknown_operation") bad.push(String(op) + "→" + c);
  }
  check("A: inherited, case-variant and non-string names are unknown operations, never dispatched", bad.length === 0, bad);
  // An array whose string form is a real name must not resolve either.
  check("A: [\"retire\"] (stringifies to a real name) is refused", !isNodeOperation(["retire"]));
}

// Handler level: signed-in principals through the real router's session layer.
const ORIGIN = "https://defiscoring.com";
const hEnv = {
  HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new KV(), SESSION_HMAC_KEY: "test-session-key-s24",
  ALLOWED_ORIGINS: ORIGIN, AUDIT_ENV: "test", AUTHZ_MODE: "roles", STEP_UP_FRESHNESS_MS: "300000",
  FIXTURE_ENV_MARKER: "fixture-env-marker-" + randomBytes(8).toString("hex"),
};
const hdb = hEnv.HEALTH_DB;
const ctx = { waitUntil() {} };
const iso = (d) => new Date(d).toISOString().replace(/\.\d{3}Z$/, "Z");
async function signIn(n) {
  const address = addrFor(n);
  const nr = await worker.fetch(new Request(ORIGIN + "/api/auth/nonce?address=" + address, { headers: { origin: ORIGIN } }), hEnv, ctx);
  const nonce = await nr.json();
  const msg = ["defiscoring.com wants you to sign in with your Ethereum account:", nonce.address_checksum, "", "Sign in to DeFi Scoring.", "",
    "URI: https://defiscoring.com/", "Version: 1", "Chain ID: 1", "Nonce: " + nonce.nonce, "Issued At: " + iso(Date.now())].join("\n");
  const r = await worker.fetch(new Request(ORIGIN + "/api/auth/verify", {
    method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" }, body: JSON.stringify({ message: msg, signature: sign(msg, n) }),
  }), hEnv, ctx);
  const id = (await hdb.prepare("SELECT id FROM users WHERE primary_wallet = ?").bind(address).first()).id;
  return { id, cookie: (r.headers.get("set-cookie") || "").split(";")[0] };
}
let fxn = 0;
const assign = (p, role) => hdb.prepare(
  `INSERT INTO role_assignments (id, principal_id, role_id, status, granted_by, granted_at, expires_at, reason) VALUES (?, ?, ?, 'active', 'fixture', ?, NULL, 'fixture')`
).bind("s24fx" + (++fxn), p.id, role, Date.now()).run();
{
  await seedChain(hdb, [["EH1", "dom-1"], ["EH2", "dom-2"]]);
  const analyst = await signIn(0x61); await assign(analyst, "analyst");
  const infra = await signIn(0x62); await assign(infra, "infra_operator");
  const owner = await signIn(0x63); await assign(owner, "owner");
  const auditRows = async () => (await hdb.prepare("SELECT COUNT(*) AS c FROM admin_audit_log").first()).c;
  const epState = async (id) => (await hdb.prepare("SELECT enrollment_state, traffic_bps, version FROM provider_endpoints WHERE id = ?").bind(id).first());
  const send = async (p, op, body = { reason: "s24 fixture" }, spy = null) => {
    const req = new Request(ORIGIN + `/api/admin/nodes/EH1/${encodeURIComponent(op)}`, {
      method: "POST", headers: { origin: ORIGIN, "content-type": "application/json", ...(p ? { cookie: p.cookie } : {}) }, body: JSON.stringify(body),
    });
    if (spy) { const orig = req.json.bind(req); req.json = () => { spy.read = true; return orig(); }; }
    const r = await handleAdminNodeTransition(req, hEnv, "EH1", op);
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch {}
    return { status: r.status, json, text };
  };
  const before = { audit: await auditRows(), ep: await epState("EH1") };

  const leaks = [];
  for (const p of [analyst, infra, owner]) {
    for (const op of ["constructor", "toString", "__proto__", "valueOf"]) {
      const r = await send(p, op);
      if (r.status !== 404 || r.json?.error !== "unknown_operation" || r.text.includes(hEnv.FIXTURE_ENV_MARKER) || r.text.includes(hEnv.SESSION_HMAC_KEY)) leaks.push({ op, status: r.status, body: r.text.slice(0, 120) });
    }
  }
  check("A/handler: inherited operation names answer 404 unknown_operation for every role, with no env value in the body", leaks.length === 0, leaks);
  check("A/handler: signed out → 401 before the operation name is considered", (await send(null, "constructor")).status === 401);

  const spyA = {}; const ra = await send(analyst, "retire", { reason: "s24" }, spyA);
  check("A/handler: analyst retire → 403 not_permitted, body never read", ra.status === 403 && !spyA.read, { status: ra.status, read: spyA.read, body: ra.json });
  const spyI = {}; const ri = await send(infra, "retire", { reason: "s24" }, spyI);
  check("A/handler: infra operator retire → 403 (retire is owner-only), body never read", ri.status === 403 && !spyI.read, { status: ri.status, read: spyI.read });
  const spyQ = {}; const rq = await send(infra, "quarantine", { reason: "s24" }, spyQ);
  check("A/handler: infra operator quarantine → 403, body never read", rq.status === 403 && !spyQ.read, { status: rq.status });
  check("A/handler: refusals changed nothing (endpoint row and audit log)",
    JSON.stringify(await epState("EH1")) === JSON.stringify(before.ep) && (await auditRows()) === before.audit);
  // Positive control: the owner passes the handler gate and the library does the transition.
  const spyO = {}; const ro = await send(owner, "quarantine", { reason: "s24 positive control" }, spyO);
  check("A/handler: owner quarantine passes the gate and the library commits it", ro.status === 200 && spyO.read && (await epState("EH1")).enrollment_state === "quarantined", { status: ro.status, body: ro.json });
}

// =====================================================================================
// B. Revoked secret reuse (criteria 40/43)
// =====================================================================================
{
  const db = new D1("./migrations");
  await seedChain(db, [["EC1", "dom-1"], ["EC2", "dom-2"]]);
  const fake = (t) => "fixture-" + t + "-" + randomBytes(12).toString("hex");
  const V1 = fake("v1"), V2 = fake("v2"), VS = fake("shared");
  const env = { HEALTH_DB: db, AUDIT_ENV: "test", AUTHZ_MODE: "roles", STEP_UP_FRESHNESS_MS: "300000",
    FIX_EC1_V1: V1, FIX_EC1_V2: V2, FIX_EC1_COPY: V1, FIX_SHARED: VS };
  const probe = async () => ({ ok: true, networkId: NET });
  const add = (ref, secretName, endpointId = "EC1") => addCredential(env, OWNER_P, { endpointId, ref, secretName, envClass: "fixture" }, { reason: "s24 add" });
  const up = async (ref) => { await verifyCredential(env, OWNER_P, ref, { probe, reason: "s24 probe" }); await activateCredential(env, OWNER_P, ref, { reason: "s24 activate" }); };

  await add("cred:ec1.v1", "FIX_EC1_V1"); await up("cred:ec1.v1");
  await revokeCredential(env, OWNER_P, "cred:ec1.v1", { reason: "s24 compromise drill" });
  check("B: a revoked reference's secret name cannot be registered again", (await code(() => add("cred:ec1.again", "FIX_EC1_V1"))) === "secret_revoked");
  check("B: …nor on another endpoint", (await code(() => add("cred:ec2.again", "FIX_EC1_V1", "EC2"))) === "secret_revoked");
  check("B: the refusal wrote no row", !(await db.prepare("SELECT 1 FROM chain_credentials WHERE ref IN ('cred:ec1.again','cred:ec2.again')").first()));

  // The revoked value under a fresh name: accepted at add (the name is new), refused at verify (fingerprint).
  await add("cred:ec1.copy", "FIX_EC1_COPY");
  check("B: the revoked value under a new secret name is refused at verification",
    (await code(() => verifyCredential(env, OWNER_P, "cred:ec1.copy", { probe, reason: "s24 probe copy" }))) === "secret_revoked");
  const copy = await db.prepare("SELECT state, fingerprint FROM chain_credentials WHERE ref = 'cred:ec1.copy'").first();
  check("B: …and the copy stays pending with no fingerprint, so it can never activate",
    copy.state === "pending_verification" && copy.fingerprint == null &&
    (await code(() => activateCredential(env, OWNER_P, "cred:ec1.copy", { reason: "s24" }))) === "not_verified", copy);
  await revokeCredential(env, OWNER_P, "cred:ec1.copy", { reason: "s24 cleanup" });

  // Rotation: the retired value cannot come back under a fresh name either.
  await add("cred:ec1.v2", "FIX_EC1_V2"); await up("cred:ec1.v2");
  check("B: a fresh, never-ended secret is accepted (positive control)",
    (await db.prepare("SELECT state FROM chain_credentials WHERE ref = 'cred:ec1.v2'").first()).state === "active");

  // Decision 2a: a secret still named by a live reference was never deleted; sharing stays allowed.
  await add("cred:ec2.s1", "FIX_SHARED", "EC2"); await up("cred:ec2.s1");
  await db.prepare(`INSERT INTO chain_credentials (ref, endpoint_id, secret_name, env_class, state, created_by, created_at) VALUES ('cred:ec2.raw', 'EC2', 'FIX_SHARED', 'fixture', 'pending_verification', 'fx', 0)`).run();
  await db.prepare("UPDATE chain_credentials SET state='revoked' WHERE ref='cred:ec2.raw'").run();
  await revokeCredential(env, OWNER_P, "cred:ec2.s1", { reason: "s24 end shared" }).catch(() => {});
  check("B: once no live reference names the shared secret, it is refused too",
    (await code(() => add("cred:ec2.s3", "FIX_SHARED", "EC2"))) === "secret_revoked");

  // Concurrency: two adds racing with the same ended name both refuse.
  const race = await Promise.all([add("cred:r1", "FIX_EC1_V1").then(() => "ok", (e) => e.code), add("cred:r2", "FIX_EC1_V1").then(() => "ok", (e) => e.code)]);
  check("B: concurrent re-registrations of an ended secret are both refused", race.every((x) => x === "secret_revoked"), race);
  const seen = JSON.stringify((await db.prepare("SELECT * FROM admin_audit_log").all()).results);
  check("B: no fake secret value appears in any audit row", ![V1, V2, VS].some((v) => seen.includes(v)));
}

// =====================================================================================
// C. Routing authorization and step-up (criterion 44)
// =====================================================================================
{
  const db = new D1("./migrations");
  await seedChain(db, [["RA", "dom-1"], ["RB", "dom-1"], ["RC", "dom-2"]]);
  const env = { HEALTH_DB: db, AUDIT_ENV: "test", AUTHZ_MODE: "roles", STEP_UP_FRESHNESS_MS: "300000", STEP_UP_ENFORCE: "routing" };
  let registry = await loadRegistry(db);
  const ver = (id) => registry.endpoints.find((e) => e.id === id).version;
  const alloc = (id, bps, rank = null) => ({ endpoint_id: id, endpoint_version: ver(id), traffic_bps: bps, standby_rank: rank, failure_domain: id === "RC" ? "dom-2" : "dom-1" });
  const S = { env: "staging", chainId: "fixture-evm", capability: "state_at_block", workload: "scoring" };
  const content1 = { allocations: [alloc("RA", 7000), alloc("RB", 3000), alloc("RC", 0, 1)] };
  const content2 = { allocations: [alloc("RA", 5000), alloc("RC", 5000), alloc("RB", 0, 1)] };
  let k = 0; const idem = () => "s24-idem-" + String(++k).padStart(4, "0");
  const revCount = async () => (await db.prepare("SELECT COUNT(*) n FROM routing_revisions").first()).n;
  const consumptions = async (grant) => (await db.prepare("SELECT COUNT(*) n FROM step_up_consumptions WHERE grant_id = ?").bind(grant).first()).n;
  async function grant(p, op, payload) {
    const c = await issueChallenge(env, { principal: p.user, action: ROUTING_PERMISSION, resource: routingResource(S), payload: { op, ...payload } });
    return (await verifyChallenge(env, { principal: p.user, challengeId: c.challengeId, signature: sign(c.statement, p.n) })).grantId;
  }

  // Every non-owner role, no role, an owner scoped elsewhere and a legacy flag holder: refused, nothing written.
  const denied = [];
  for (const [label, p] of Object.entries({ INFRA, ANALYST, AUDITOR, PUBLISHER, STEWARD, NOROLE, OWNER_OTHER_CHAIN, LEGACY_ADMIN })) {
    const c = await code(() => routingAdmin.propose(env, p, registry, { scope: S, content: content1, reason: "s24 " + label, idempotencyKey: idem() }));
    if (c !== "forbidden") denied.push({ label, c });
  }
  check("C: propose refused for infra operator, analyst, auditor, publisher, steward, no role, out-of-scope owner and legacy flag", denied.length === 0, denied);
  check("C: refused proposals wrote nothing", (await revCount()) === 0);
  check("C: an unauthenticated context is refused", (await code(() => routingAdmin.propose(env, { user: { id: "x" } }, registry, { scope: S, content: content1, reason: "s24", idempotencyKey: idem() }))) === "forbidden");

  const p1 = await routingAdmin.propose(env, OWNER_P, registry, { scope: S, content: content1, reason: "s24 initial policy", idempotencyKey: idem() });
  const r1 = p1.revision;
  check("C: owner P proposes (no step-up needed to propose)", r1.status === "proposed" && r1.proposed_by === OWNER_P.user.id);

  // Approve: role, step-up, binding.
  check("C: infra operator cannot approve", (await code(() => routingAdmin.approve(env, INFRA, { revisionId: r1.id, contentHash: r1.content_hash }))) === "forbidden");
  check("C: owner Q approve without a grant → step_up_required, still proposed",
    (await code(() => routingAdmin.approve(env, OWNER_Q, { revisionId: r1.id, contentHash: r1.content_hash }))) === "step_up_required" &&
    (await getRevision(db, r1.id)).status === "proposed");
  const gWrongHash = await grant(OWNER_Q, "approve", { revision_id: r1.id, content_hash: "sha256:" + "0".repeat(64) });
  check("C: a grant for another content hash is refused", (await code(() => routingAdmin.approve(env, OWNER_Q, { revisionId: r1.id, contentHash: r1.content_hash, stepUpGrant: gWrongHash }))) === "step_up_required");
  const gApplyOp = await grant(OWNER_Q, "apply", { revision_id: r1.id, content_hash: r1.content_hash, expected_active_id: null });
  check("C: an apply grant cannot approve", (await code(() => routingAdmin.approve(env, OWNER_Q, { revisionId: r1.id, contentHash: r1.content_hash, stepUpGrant: gApplyOp }))) === "step_up_required");
  const gOtherPerson = await grant(OWNER_P, "approve", { revision_id: r1.id, content_hash: r1.content_hash });
  check("C: another principal's grant is refused", (await code(() => routingAdmin.approve(env, OWNER_Q, { revisionId: r1.id, contentHash: r1.content_hash, stepUpGrant: gOtherPerson }))) === "step_up_required");
  check("C: the proposer cannot approve even with a valid grant (two-person)",
    (await code(() => routingAdmin.approve(env, OWNER_P, { revisionId: r1.id, contentHash: r1.content_hash, stepUpGrant: gOtherPerson }))) === "self_approval");
  check("C: …and that refused self-approval did not consume the grant", (await consumptions(gOtherPerson)) === 0);

  // Concurrency: one grant, two simultaneous approvals → one approval, one consumption.
  const gQ = await grant(OWNER_Q, "approve", { revision_id: r1.id, content_hash: r1.content_hash });
  const race = await Promise.all([1, 2].map(() => routingAdmin.approve(env, OWNER_Q, { revisionId: r1.id, contentHash: r1.content_hash, stepUpGrant: gQ }).then(() => "ok", (e) => e.code || e.message)));
  const approvedEvents = (await db.prepare("SELECT COUNT(*) n FROM routing_events WHERE revision_id = ? AND kind = 'approved'").bind(r1.id).first()).n;
  check("C: one grant raced twice → exactly one approval, one consumption, one event",
    race.filter((x) => x === "ok").length === 1 && (await consumptions(gQ)) === 1 && approvedEvents === 1 && (await getRevision(db, r1.id)).approved_by === OWNER_Q.user.id, { race, approvedEvents });

  // Atomicity: the grant is consumed elsewhere between the check and the write
  // (a concurrent request holding the same grant). The approval must not land.
  {
    const p2 = (await routingAdmin.propose(env, OWNER_P, registry, { scope: { ...S, workload: "atomic" }, content: content1, reason: "s24 atomic", idempotencyKey: idem() })).revision;
    const c = await issueChallenge(env, { principal: OWNER_Q.user, action: ROUTING_PERMISSION, resource: routingResource({ ...S, workload: "atomic" }), payload: { op: "approve", revision_id: p2.id, content_hash: p2.content_hash } });
    const g2 = (await verifyChallenge(env, { principal: OWNER_Q.user, challengeId: c.challengeId, signature: sign(c.statement, OWNER_Q.n) })).grantId;
    const realBatch = db.batch.bind(db);
    db.batch = async (stmts) => {
      db.batch = realBatch;   // once: the competing request consumes the grant first
      const g = await db.prepare("SELECT * FROM step_up_grants WHERE id = ?").bind(g2).first();
      await db.prepare("INSERT INTO step_up_consumptions (grant_id, principal_id, action, payload_digest, consumed_at, request_id) VALUES (?, ?, ?, ?, ?, 'competing')")
        .bind(g.id, g.principal_id, g.action, g.payload_digest, Date.now()).run();
      return realBatch(stmts);
    };
    const c2 = await code(() => routingAdmin.approve(env, OWNER_Q, { revisionId: p2.id, contentHash: p2.content_hash, stepUpGrant: g2 }));
    db.batch = realBatch;
    const after = await getRevision(db, p2.id);
    const ev = (await db.prepare("SELECT COUNT(*) n FROM routing_events WHERE revision_id = ? AND kind = 'approved'").bind(p2.id).first()).n;
    check("C: a grant consumed by a competing request between check and write → approval refused, revision still proposed, no event",
      c2 !== null && after.status === "proposed" && after.approved_by == null && ev === 0 && (await consumptions(g2)) === 1, { c2, status: after.status, ev });
  }

  // Apply: grant bound to the expected parent too.
  check("C: apply without a grant → step_up_required, nothing active",
    (await code(() => routingAdmin.apply(env, OWNER_Q, registry, { revisionId: r1.id, expectedActiveId: null, reason: "s24 go" }))) === "step_up_required" && !(await loadActive(db, S)));
  const gWrongParent = await grant(OWNER_Q, "apply", { revision_id: r1.id, content_hash: r1.content_hash, expected_active_id: "rev_someone_else" });
  check("C: a grant bound to another expected parent is refused",
    (await code(() => routingAdmin.apply(env, OWNER_Q, registry, { revisionId: r1.id, expectedActiveId: null, reason: "s24 go", stepUpGrant: gWrongParent }))) === "step_up_required");
  const gReplay = gQ;   // the consumed approval grant
  check("C: replaying the consumed approval grant on apply is refused",
    (await code(() => routingAdmin.apply(env, OWNER_Q, registry, { revisionId: r1.id, expectedActiveId: null, reason: "s24 go", stepUpGrant: gReplay }))) === "step_up_required");
  check("C: auditor cannot apply", (await code(() => routingAdmin.apply(env, AUDITOR, registry, { revisionId: r1.id, expectedActiveId: null, reason: "s24" }))) === "forbidden");
  const gApply = await grant(OWNER_Q, "apply", { revision_id: r1.id, content_hash: r1.content_hash, expected_active_id: null });
  const act = await routingAdmin.apply(env, OWNER_Q, registry, { revisionId: r1.id, expectedActiveId: null, reason: "s24 go", stepUpGrant: gApply });
  check("C: owner applies with a bound grant → active, grant consumed once", act && act.revision.id === r1.id && (await consumptions(gApply)) === 1, act);

  // Concurrent applies of two approved revisions from the same parent: one wins.
  const mk = async (content) => {
    const p = (await routingAdmin.propose(env, OWNER_P, registry, { scope: S, content, reason: "s24 next", idempotencyKey: idem() })).revision;
    await routingAdmin.approve(env, OWNER_Q, { revisionId: p.id, contentHash: p.content_hash, stepUpGrant: await grant(OWNER_Q, "approve", { revision_id: p.id, content_hash: p.content_hash }) });
    return p;
  };
  const rA = await mk(content2);
  const rB = await mk({ allocations: [alloc("RB", 6000), alloc("RC", 4000), alloc("RA", 0, 1)] });
  const gA = await grant(OWNER_Q, "apply", { revision_id: rA.id, content_hash: rA.content_hash, expected_active_id: r1.id });
  const gB = await grant(OWNER_Q, "apply", { revision_id: rB.id, content_hash: rB.content_hash, expected_active_id: r1.id });
  const both = await Promise.all([
    routingAdmin.apply(env, OWNER_Q, registry, { revisionId: rA.id, expectedActiveId: r1.id, reason: "s24 race a", stepUpGrant: gA }).then(() => "ok", (e) => e.code),
    routingAdmin.apply(env, OWNER_Q, registry, { revisionId: rB.id, expectedActiveId: r1.id, reason: "s24 race b", stepUpGrant: gB }).then(() => "ok", (e) => e.code),
  ]);
  const pointer = (await loadActive(db, S)).revision.id;
  const actives = (await db.prepare("SELECT COUNT(*) n FROM routing_revisions WHERE status = 'active'").first()).n;
  check("C: concurrent authorized applies from one parent → one winner, one active revision, loser refused",
    both.filter((x) => x === "ok").length === 1 && both.some((x) => ["active_conflict", "stale_parent"].includes(x)) && actives === 1 && [rA.id, rB.id].includes(pointer), { both, actives });

  // Rollback is a proposal: permission only, then the same approve/apply step-up.
  check("C: analyst cannot propose a rollback",
    (await code(() => routingAdmin.proposeRollback(env, ANALYST, registry, { scope: S, toRevisionId: r1.id, reason: "s24", idempotencyKey: idem() }))) === "forbidden");
  check("C: reject needs the permission too", (await code(() => routingAdmin.reject(env, INFRA, { revisionId: rB.id, reason: "s24" }))) === "forbidden");

  // With step-up unavailable (no freshness window), approve and apply fail closed.
  const envNoWindow = { ...env, STEP_UP_FRESHNESS_MS: undefined };
  const rU = (await routingAdmin.propose(env, OWNER_P, registry, { scope: S, content: content1, reason: "s24 unavailable", idempotencyKey: idem() })).revision;
  check("C: step-up unavailable → approve refused (step_up_unavailable)",
    (await code(() => routingAdmin.approve(envNoWindow, OWNER_Q, { revisionId: rU.id, contentHash: rU.content_hash }))) === "step_up_unavailable");

  // Lint: worker code reaches routing changes only through routingAdmin.
  const RAW = ["propose", "approve", "apply", "reject", "proposeRollback"];
  const offenders = [];
  const walk = (dir) => {
    for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, f.name);
      if (f.isDirectory()) walk(p);
      else if (/\.(m?js)$/.test(f.name) && !p.endsWith(path.join("chain", "routing-policy.js"))) {
        const src = fs.readFileSync(p, "utf8");
        for (const m of src.matchAll(/import\s*\{([^}]*)\}\s*from\s*["'][^"']*routing-policy\.js["']/g)) {
          const names = m[1].split(",").map((s) => s.trim().split(/\s+as\s+/)[0]).filter(Boolean);
          const hit = names.filter((n) => RAW.includes(n));
          if (hit.length) offenders.push({ file: p, hit });
        }
        if (/import\s*\*\s*as\s+\w+\s*from\s*["'][^"']*routing-policy\.js["']/.test(src)) offenders.push({ file: p, hit: ["namespace import"] });
      }
    }
  };
  walk("./worker");
  check("C: lint — no worker module imports the raw routing write functions", offenders.length === 0, offenders);
  // Positive control for the lint: the raw API still exists for tests and the simulator.
  check("C: raw propose remains available to tests (fixture-only path)", typeof rawPropose === "function");
}

// =====================================================================================
// D. Retirement is terminal; restore re-applies audited ends (criteria 42/47)
// =====================================================================================
{
  const env = { HEALTH_DB: new D1("./migrations"), AUDIT_ENV: "test", AUTHZ_MODE: "roles", STEP_UP_FRESHNESS_MS: "300000" };
  const db = env.HEALTH_DB;
  const VR = "fixture-retire-" + randomBytes(12).toString("hex");
  env.FIX_ER_KEY = VR;
  await seedChain(db, [["ER", "dom-1"], ["EQ", "dom-1"], ["EV", "dom-2"], ["EX", "dom-2"], ["EK", "dom-2"]]);
  const probe = async () => ({ ok: true, networkId: NET });
  await addCredential(env, OWNER_P, { endpointId: "ER", ref: "cred:er.v1", secretName: "FIX_ER_KEY", envClass: "fixture" }, { reason: "s24 add" });
  await verifyCredential(env, OWNER_P, "cred:er.v1", { probe, reason: "s24 probe" });
  await activateCredential(env, OWNER_P, "cred:er.v1", { reason: "s24 activate" });
  // EX: quarantined (audited) and then retired outside the audited path, before the backup.
  await quarantine(env, OWNER_P, "EX", { reason: "s24 quarantine before backup" });
  await db.prepare("UPDATE provider_endpoints SET enrollment_state = 'retired', traffic_bps = 0, version = version + 1 WHERE id = 'EX'").run();

  // ---- backup ----
  const TABLES = ["provider_endpoints", "chain_credentials"];
  const snap = {};
  for (const t of TABLES) snap[t] = ((await db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()).results || []).map((r) => ({ ...r }));

  // ---- after the backup: audited retire, quarantine, and a quarantine later sent back to verification ----
  await retire(env, OWNER_P, "ER", { reason: "s24 decommission" });
  await quarantine(env, OWNER_P, "EQ", { reason: "s24 wrong data" });
  await quarantine(env, OWNER_P, "EV", { reason: "s24 brief quarantine" });
  await startVerification(env, OWNER_P, "EV", { reason: "s24 recheck" });

  // Registry state machine: a retired endpoint cannot be raised by any registry path.
  const er = await db.prepare("SELECT * FROM provider_endpoints WHERE id = 'ER'").first();
  const actor = { id: "u_owner_p", label: "s24" };
  check("D: registry refuses retired → serving", (await code(() => updateEndpoint(db, { id: "ER", baseVersion: er.version, patch: { enrollment_state: "serving", traffic_bps: 10000 }, actor, reason: "s24 revive" }))) === "endpoint_retired");
  check("D: registry refuses retired → quarantined/verifying (leaving retired at all)", (await code(() => updateEndpoint(db, { id: "ER", baseVersion: er.version, patch: { enrollment_state: "verifying" }, actor, reason: "s24" }))) === "endpoint_retired");
  check("D: registry refuses traffic on a retired endpoint", (await code(() => updateEndpoint(db, { id: "ER", baseVersion: er.version, patch: { traffic_bps: 100 }, actor, reason: "s24" }))) === "endpoint_retired");
  check("D: registry refuses a new locator on a retired endpoint", (await code(() => updateEndpoint(db, { id: "ER", baseVersion: er.version, patch: { locator_ref: "bind:fixture_er2" }, actor, reason: "s24" }))) === "endpoint_retired");
  const prio = await updateEndpoint(db, { id: "ER", baseVersion: er.version, patch: { priority: 99 }, actor, reason: "s24 housekeeping" }).then((r) => r.priority, (e) => e.code);
  check("D: a non-raising field on a retired endpoint is still editable (positive control)", prio === 99, prio);

  // ---- restore: the two tables go back to the backup; the audit log is newer and trusted ----
  const restoreFrom = async (s) => {
    const triggers = ((await db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name IN ('provider_endpoints','chain_credentials')").all()).results || []);
    for (const t of triggers) await db.prepare(`DROP TRIGGER ${t.name}`).run();
    // Every row in this scenario existed at the backup, so a restore is each row set back to its snapshot.
    const PK = { provider_endpoints: "id", chain_credentials: "ref" };
    for (const t of TABLES) {
      for (const r of s[t]) {
        const cols = Object.keys(r).filter((c) => c !== PK[t]);
        await db.prepare(`UPDATE ${t} SET ${cols.map((c) => c + " = ?").join(", ")} WHERE ${PK[t]} = ?`).bind(...cols.map((c) => r[c]), r[PK[t]]).run();
      }
    }
    for (const t of triggers) await db.prepare(t.sql).run();
  };
  await restoreFrom(snap);
  const st = async (id) => (await db.prepare("SELECT enrollment_state, traffic_bps, locator_ref FROM provider_endpoints WHERE id = ?").bind(id).first());
  const routable = async (id) => (candidates(await loadRegistry(db), "fixture-evm", ["state_at_block"], {}, {})).some((e) => e.id === id);
  check("D: plain restore (observation) brings the retired and quarantined endpoints back as serving",
    (await st("ER")).enrollment_state === "serving" && (await st("EQ")).enrollment_state === "serving" && (await routable("ER")));

  const out = await runRestoreGuards(env, { now: Date.now() });
  check("D: restore guard ran with a trusted audit log", out.trust && out.trust.ok, out);
  const sER = await st("ER"), sEQ = await st("EQ"), sEV = await st("EV"), sEX = await st("EX");
  check("D: retired after the backup → retired again, no traffic, no locator", sER.enrollment_state === "retired" && sER.traffic_bps === 0 && sER.locator_ref == null, sER);
  check("D: …and its credential reference is revoked again", (await db.prepare("SELECT state FROM chain_credentials WHERE ref = 'cred:er.v1'").first()).state === "revoked");
  check("D: quarantined after the backup → quarantined again, no traffic", sEQ.enrollment_state === "quarantined" && sEQ.traffic_bps === 0, sEQ);
  check("D: neither is routable after the guard", !(await routable("ER")) && !(await routable("EQ")));
  check("D: a later audited transition is respected (quarantine → verifying is not re-quarantined)", sEV.enrollment_state !== "quarantined", sEV);
  check("D: the guard never raises (restored retired, last audit quarantined → stays retired)", sEX.enrollment_state === "retired", sEX);
  check("D: guard reports exactly ER retired and EQ quarantined",
    JSON.stringify(out.endpoints.retired.map((x) => x.endpoint_id)) === '["ER"]' && JSON.stringify(out.endpoints.quarantined.map((x) => x.endpoint_id)) === '["EQ"]', out.endpoints);
  const guardRows = (await db.prepare("SELECT * FROM admin_audit_log WHERE action = 'node.restore_guard' ORDER BY chain_seq").all()).results;
  check("D: each re-application is an audited row by system:restore-guard with a reason",
    guardRows.length === 2 && guardRows.every((r) => r.actor_id === "system:restore-guard" && r.reason && JSON.parse(r.after_json).to_state), guardRows.map((r) => r.after_json));
  const chain = (await db.prepare("SELECT * FROM admin_audit_log WHERE chain_seq IS NOT NULL ORDER BY chain_seq").all()).results;
  check("D: the audit hash chain still verifies", verifyAuditChain(chain).ok);
  check("D: no fake secret value in any audit row", !JSON.stringify(chain).includes(VR));
  const again = await runRestoreGuards(env, { now: Date.now() });
  check("D: a second run changes nothing (idempotent)", again.endpoints.retired.length === 0 && again.endpoints.quarantined.length === 0, again.endpoints);

  // An untrusted log changes nothing.
  await restoreFrom(snap);
  const seq = (await db.prepare("SELECT MAX(chain_seq) s FROM admin_audit_log").first()).s;
  const trig = ((await db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'admin_audit_log'").all()).results || []);
  for (const t of trig) await db.prepare(`DROP TRIGGER ${t.name}`).run();
  await db.prepare("UPDATE admin_audit_log SET reason = 'tampered' WHERE chain_seq = ?").bind(seq - 1).run();
  for (const t of trig) await db.prepare(t.sql).run();
  const refused = await runRestoreGuards(env, { now: Date.now() });
  check("D: a tampered audit chain → refused, and the endpoints are left as restored (owner decision)",
    !refused.ok && refused.refused === "audit_chain_invalid" && (await st("ER")).enrollment_state === "serving", { refused: refused.refused });
}

const failed = results.filter((r) => !r.ok);
console.log(`\ncontrol-plane-adversarial: ${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
