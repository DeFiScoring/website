// Step-up for sensitive admin actions (#242).
//
// Part 1 checks the policy as data: one row per permission, the five named
// classes (node credentials, source routing, model promotion, overrides, role
// grants) all required, nothing read-only required, canonical digests.
// Part 2 boots the real worker (AUTHZ_MODE=roles) with synthetic principals
// and drives the step-up challenge/verify handlers, the role-assignment
// handlers and the user PATCH: required-and-absent, verified, replayed,
// cross-action, altered payload, other principal, wrong signer, expiry at the
// boundary, concurrent consumption, mechanism disabled, per-class rollout,
// and what the audit row keeps.
//
// Every key and principal is generated here; nothing is enrolled or granted
// outside this in-memory database.
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { D1, KV } from "./d1.mjs";
import { eip191Digest } from "../worker/lib/auth.js";
import { PERMISSIONS, authorize } from "../worker/lib/permissions.js";
import { verifyAuditChain, buildAuditRow, commitAudited, AuditError } from "../worker/lib/audit.js";
import {
  STEP_UP_POLICY, STEP_UP_CLASSES, CHALLENGE_TTL_MS, STEP_UP_FRESHNESS, STEP_UP_FAILURE_STATES, stepUpAvailability,
  isEnforced, enabledMethods, freshnessMs, payloadDigest, canonical, issueChallenge, verifyChallenge, checkStepUp,
  checkTwoPerson, StepUpError, describeChange } from "../worker/lib/step-up.js";
import worker from "../worker/index.js";
import { handleAdminRoleGrant, handleAdminRoleRevoke } from "../worker/handlers/admin/roles.js";
import { handleAdminStepUpChallenge, handleAdminStepUpVerify, handleAdminStepUpCancel } from "../worker/handlers/admin/step-up.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
async function errCode(fn) { try { await fn(); return null; } catch (e) { return e instanceof StepUpError || e instanceof AuditError ? e.code : e.message; } }

// ---- part 1: policy as data -------------------------------------------------------
check("policy has exactly one row per permission",
  JSON.stringify(Object.keys(STEP_UP_POLICY).sort()) === JSON.stringify(Object.keys(PERMISSIONS).sort()),
  { missing: Object.keys(PERMISSIONS).filter((a) => !STEP_UP_POLICY[a]), extra: Object.keys(STEP_UP_POLICY).filter((a) => !PERMISSIONS[a]) });
const REQUIRED_BY_BRIEF = {
  credentials: ["credentials.rotate"],
  routing: ["routing.publish", "traffic.allocate", "registry.endpoint.update"],
  model: ["model.promote", "model.rollback"],
  override: ["evidence.override", "corrections.apply"],
  roles: ["roles.grant", "roles.revoke", "users.admin_flag", "recovery.execute"],
};
for (const [cls, actions] of Object.entries(REQUIRED_BY_BRIEF)) {
  check(`class ${cls}: ${actions.join(", ")} require step-up`, actions.every((a) => STEP_UP_POLICY[a].required && STEP_UP_POLICY[a].class === cls),
    actions.map((a) => [a, STEP_UP_POLICY[a]]));
}
check("every required row names a known class", Object.values(STEP_UP_POLICY).every((p) => !p.required || STEP_UP_CLASSES.includes(p.class)));
check("no read-only action requires step-up", Object.entries(STEP_UP_POLICY).every(([a, p]) => !p.required || PERMISSIONS[a].mutates));
check("changing the step-up policy itself is stepped up and two-person", STEP_UP_POLICY["policy.update"].required && STEP_UP_POLICY["policy.update"].twoPerson);
// Owner decision on #214 (2026-12-10): "Super Admin | every node action: canary, allocation, drain,
// rollback, quarantine, rotate, revoke, retire, register and verify | Step-up: each one".
for (const a of ["registry.endpoint.update", "registry.endpoint.retire", "traffic.allocate", "routing.publish", "endpoint.quarantine", "credentials.rotate"]) {
  check(`owner decision (#214): node action ${a} is stepped up`, STEP_UP_POLICY[a].required === true && STEP_UP_CLASSES.includes(STEP_UP_POLICY[a].class), STEP_UP_POLICY[a]);
}
check("retire and quarantine are routing class (one enforcement switch with allocation)",
  STEP_UP_POLICY["registry.endpoint.retire"].class === "routing" && STEP_UP_POLICY["endpoint.quarantine"].class === "routing");

check("digest is independent of key order", payloadDigest("roles.grant", { principal_id: "u1" }, { role_id: "analyst", scope: null }) ===
  payloadDigest("roles.grant", { principal_id: "u1" }, { scope: null, role_id: "analyst" }));
check("digest binds action, resource and payload",
  new Set([
    payloadDigest("roles.grant", { principal_id: "u1" }, { role_id: "analyst" }),
    payloadDigest("roles.revoke", { principal_id: "u1" }, { role_id: "analyst" }),
    payloadDigest("roles.grant", { principal_id: "u2" }, { role_id: "analyst" }),
    payloadDigest("roles.grant", { principal_id: "u1" }, { role_id: "auditor" }),
  ]).size === 4);
check("canonical JSON sorts nested keys", canonical({ b: { d: 1, c: [2, { f: 1, e: 0 }] }, a: null }) === '{"a":null,"b":{"c":[2,{"e":0,"f":1}],"d":1}}');

check("enforcement off by default (rollout by configuration)", !isEnforced({}, "roles.grant"));
check("a mistyped class or mode widens nothing: every class is enforced, no action is allowed (#239, #242)", isEnforced({ STEP_UP_ENFORCE: "role" }, "roles.grant") && isEnforced({ STEP_UP_ENFORCE: "role" }, "traffic.allocate")
  && !authorize({ id: "a", is_admin: 1 }, "users.read", {}, { mode: "role" }).allow);
check("STEP_UP_ENFORCE=roles enforces role actions only", isEnforced({ STEP_UP_ENFORCE: "roles" }, "roles.grant") &&
  isEnforced({ STEP_UP_ENFORCE: "roles" }, "users.admin_flag") && !isEnforced({ STEP_UP_ENFORCE: "roles" }, "traffic.allocate"));
check("STEP_UP_ENFORCE=all enforces every required action, never a routine one",
  Object.entries(STEP_UP_POLICY).every(([a, p]) => isEnforced({ STEP_UP_ENFORCE: "all" }, a) === !!p.required));
check("freshness window is a named configuration value and a recorded unknown (no default)",
  STEP_UP_FRESHNESS.status === "unknown" && STEP_UP_FRESHNESS.config === "STEP_UP_FRESHNESS_MS" &&
  freshnessMs({}) === null && freshnessMs({ STEP_UP_FRESHNESS_MS: "" }) === null && freshnessMs({ STEP_UP_FRESHNESS_MS: "120000" }) === 120000);
check("freshness: invalid values are treated as unset, never guessed",
  ["x", "0", "-5", "1.5", "Infinity", "1e400"].every((v) => freshnessMs({ STEP_UP_FRESHNESS_MS: v }) === null));
check("availability: freshness unset → unavailable (freshness_unset); no method → unavailable (no_method)",
  stepUpAvailability({}).reason === "freshness_unset" && stepUpAvailability({ STEP_UP_FRESHNESS_MS: "1000", STEP_UP_METHODS: "none" }).reason === "no_method" &&
  stepUpAvailability({ STEP_UP_FRESHNESS_MS: "1000" }).ok === true);
check("every failure state is a refusal (4xx) with a stable error code",
  Object.values(STEP_UP_FAILURE_STATES).every((f) => f.status >= 400 && f.status < 500 && /^[a-z_]+$/.test(f.error)));
check("methods: default wallet_signature; 'none' disables; unknown ignored",
  enabledMethods({}).join() === "wallet_signature" && enabledMethods({ STEP_UP_METHODS: "none" }).length === 0 &&
  enabledMethods({ STEP_UP_METHODS: "sms" }).length === 0);
check("two-person: proposer's own approval refused where configured",
  checkTwoPerson("model.promote", { proposerId: "a", approverId: "a" }).error === "self_approval" &&
  checkTwoPerson("model.promote", { proposerId: "a", approverId: "b" }).ok &&
  checkTwoPerson("model.promote", { proposerId: "a" }).error === "second_approver_required" &&
  checkTwoPerson("roles.grant", { proposerId: "a", approverId: "a" }).ok);

// The signed words come from the change, never from the page.
{
  const d = describeChange, A = "acc_1";
  for (const [name, got, want] of [
    ["a role grant", d("roles.grant", { principal_id: A }, { role_id: "auditor", scope: null, expires_at: null }), "Give role auditor to account acc_1, all scopes, no expiry"],
    ["a limited role grant", d("roles.grant", { principal_id: A }, { role_id: "infra_operator", scope: '{"env":"preview"}', expires_at: 1900000000000 }), 'Give role infra_operator to account acc_1, scope {"env":"preview"}, expires 2030-03-17T17:46:40.000Z'],
    ["the first owner", d("roles.grant", { principal_id: A }, { role_id: "owner", bootstrap: true }), "Give role owner to account acc_1 (first owner)"],
    ["a role change", d("roles.grant", { assignment_id: "ra_1" }, { expires_at: null }), "Change role assignment ra_1: no expiry"],
    ["a role change of scope", d("roles.grant", { assignment_id: "ra_1" }, { scope_json: null }), "Change role assignment ra_1: all scopes"],
    ["a revocation", d("roles.revoke", { assignment_id: "ra_1" }, {}), "Revoke role assignment ra_1"],
    ["revoking every role", d("roles.revoke", { principal_id: A }, { all: true }), "Revoke every role of account acc_1"],
    ["a recovery", d("recovery.execute", { request_id: "rec_1" }, { beneficiary_id: "acc_2", kind: "compromised_key", subject_owner_id: A }), "Complete owner recovery rec_1 (compromised_key): owner role to account acc_2, replacing account acc_1"],
    ["an endpoint change", d("traffic.allocate", { endpoint_id: "E1" }, { kind: "increase", from_bps: 0, to_bps: 9 }), "traffic.allocate on endpoint_id E1 (details: only in the digest)"],
  ]) check("statement: " + name + " is described from the change", got === want, got);
  check("statement: an unexpected field is not left out silently", /details: only in the digest/.test(d("roles.grant", { principal_id: A }, { role_id: "auditor", scope: null, expires_at: null, extra: 1 })) &&
    /details: only in the digest/.test(d("roles.revoke", { principal_id: A }, { all: "yes" })));
  check("statement: an id cannot write words of its own", !/reading/.test(d("roles.revoke", { assignment_id: "ra_1 (reading a report)" }, {})));
}

// ---- part 2: real worker --------------------------------------------------------------
// A fixture freshness value: the real one is an owner decision (#242).
const FIXTURE_FRESHNESS_MS = 300_000;
const ORIGIN = "https://defiscoring.com";
const env = {
  HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new KV(), SESSION_HMAC_KEY: "test-session-key",
  ALLOWED_ORIGINS: ORIGIN, AUDIT_ENV: "test", AUTHZ_MODE: "roles", STEP_UP_ENFORCE: "all",
  STEP_UP_FRESHNESS_MS: String(FIXTURE_FRESHNESS_MS),
};
const db = env.HEALTH_DB;
const ctx = { waitUntil() {} };
const keyFor = (n) => new Uint8Array(32).fill(n);
const addrFor = (n) => "0x" + Buffer.from(keccak_256(secp256k1.getPublicKey(keyFor(n), false).slice(1))).toString("hex").slice(-40);
const sign = (msg, n) => { const s = secp256k1.sign(eip191Digest(msg), keyFor(n)); return "0x" + Buffer.from(s.toCompactRawBytes()).toString("hex") + (27 + s.recovery).toString(16).padStart(2, "0"); };
const iso = (d) => new Date(d).toISOString().replace(/\.\d{3}Z$/, "Z");
const req = (path, { cookie, method = "GET", body, headers = {} } = {}) => new Request(ORIGIN + path, {
  method, headers: { origin: ORIGIN, ...(cookie ? { cookie } : {}), ...(body ? { "content-type": "application/json" } : {}), ...headers },
  body: body ? JSON.stringify(body) : undefined,
});
const call = async (path, opts) => { const r = await worker.fetch(req(path, opts), env, ctx); const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch {} return { status: r.status, text: t, json: j }; };
const direct = async (fn, path, opts, ...args) => { const r = await fn(req(path, opts), env, ...args); const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch {} return { status: r.status, text: t, json: j }; };
async function signIn(n) {
  const address = addrFor(n);
  const nonce = (await call("/api/auth/nonce?address=" + address)).json;
  const msg = ["defiscoring.com wants you to sign in with your Ethereum account:", nonce.address_checksum, "", "Sign in to DeFi Scoring.", "",
    "URI: https://defiscoring.com/", "Version: 1", "Chain ID: 1", "Nonce: " + nonce.nonce, "Issued At: " + iso(Date.now())].join("\n");
  const r = await worker.fetch(req("/api/auth/verify", { method: "POST", body: { message: msg, signature: sign(msg, n) } }), env, ctx);
  const id = (await db.prepare("SELECT id FROM users WHERE primary_wallet = ?").bind(address).first()).id;
  return { n, id, address, cookie: (r.headers.get("set-cookie") || "").split(";")[0] };
}
// Harness stand-in for the bootstrap ceremony (#243): not a grant path.
const fixtureAssign = (principal, role) => db.prepare(
  `INSERT INTO role_assignments (id, principal_id, role_id, scope_json, status, granted_by, granted_at, expires_at, reason)
   VALUES (?, ?, ?, NULL, 'active', 'fixture', ?, NULL, 'fixture')`
).bind("fx_" + role + "_" + principal.id.slice(-6), principal.id, role, Date.now()).run();

const owner = await signIn(0xc1), owner2 = await signIn(0xc2), auditor = await signIn(0xc3), customer = await signIn(0xc4), other = await signIn(0xc5);
const support = await signIn(0xc6);
await fixtureAssign(owner, "owner");
await fixtureAssign(owner2, "owner");
await fixtureAssign(auditor, "auditor");
await fixtureAssign(support, "support");

const auditCount = async () => (await db.prepare("SELECT COUNT(*) n FROM admin_audit_log").first()).n;
const assignments = async (pid) => (await db.prepare("SELECT COUNT(*) n FROM role_assignments WHERE principal_id = ? AND status = 'active'").bind(pid).first()).n;

async function stepUp(p, action, resource, payload, signer = p.n) {
  const c = await direct(handleAdminStepUpChallenge, "/api/admin/step-up/challenge", { cookie: p.cookie, method: "POST", body: { action, resource, payload, summary: "fixture change" } });
  if (c.status !== 201) return { challenge: c };
  const v = await direct(handleAdminStepUpVerify, "/api/admin/step-up/verify", { cookie: p.cookie, method: "POST", body: { challenge_id: c.json.challenge_id, signature: sign(c.json.statement, signer) } });
  return { challenge: c, verify: v, grant: v.json && v.json.grant_id };
}
const grantBody = (pid, role, extra = {}) => ({ principal_id: pid, role_id: role, reason: "fixture grant", ...extra });
const grantPayload = (role) => ({ role_id: role, scope: null, expires_at: null });

// Required and absent.
let before = await auditCount();
let r = await direct(handleAdminRoleGrant, "/api/admin/roles/assignments", { cookie: owner.cookie, method: "POST", body: grantBody(customer.id, "analyst") });
check("roles.grant without a grant → 403 step_up_required with digest and challenge route",
  r.status === 403 && r.json.error === "step_up_required" && r.json.payload_digest === payloadDigest("roles.grant", { principal_id: customer.id }, grantPayload("analyst")) &&
  r.json.challenge === "/api/admin/step-up/challenge", r.json);
check("…and nothing was written", (await assignments(customer.id)) === 0 && (await auditCount()) === before);

// Challenge is issued only for an action the caller may take.
r = await direct(handleAdminStepUpChallenge, "/api/admin/step-up/challenge", { cookie: auditor.cookie, method: "POST", body: { action: "roles.grant", resource: { principal_id: customer.id }, payload: grantPayload("analyst") } });
check("challenge refused for an action the caller may not take", r.status === 403 && !r.json.statement, r.json);
r = await direct(handleAdminStepUpChallenge, "/api/admin/step-up/challenge", { cookie: owner.cookie, method: "POST", body: { action: "users.read" } });
check("challenge for a routine action → step_up_not_required", r.status === 400 && r.json.error === "step_up_not_required", r.json);
r = await direct(handleAdminStepUpChallenge, "/api/admin/step-up/challenge", { method: "POST", body: { action: "roles.grant" } });
check("challenge without a session → 401", r.status === 401);

// Verified and fresh.
const s1 = await stepUp(owner, "roles.grant", { principal_id: customer.id }, grantPayload("analyst"));
const st = s1.challenge.json.statement;
check("statement is human-readable and names action, principal, wallet, digest, nonce and expiry",
  st.startsWith("DeFi Scoring admin step-up") && st.includes("Action: roles.grant") && st.includes("Principal: " + owner.id) &&
  st.includes("Wallet: " + owner.address.toLowerCase()) && st.includes("Change digest: " + s1.challenge.json.payload_digest) &&
  /\nNonce: [0-9a-f]{32}\n/.test(st) && st.includes("Expires At: ") && st.includes("Environment: test"), st);
check("verify returns a grant", s1.verify.status === 200 && typeof s1.grant === "string", s1.verify.json);
before = await auditCount();
r = await direct(handleAdminRoleGrant, "/api/admin/roles/assignments", { cookie: owner.cookie, method: "POST", body: grantBody(customer.id, "analyst", { step_up_grant: s1.grant }) });
check("roles.grant with a fresh grant succeeds", r.status === 201 && (await assignments(customer.id)) === 1, r.json);
const assignmentId = r.json.assignment && r.json.assignment.id;
const row = await db.prepare("SELECT * FROM admin_audit_log WHERE action = 'role.grant' ORDER BY created_at DESC LIMIT 1").first();
const su = JSON.parse(row.step_up_json || "null");
check("audit row records method class, verification time, freshness and a nonce reference",
  su && su.method_class === "wallet_signature" && Number.isFinite(su.verified_at) && su.freshness_ms === FIXTURE_FRESHNESS_MS &&
  /^sha256:[0-9a-f]{16}$/.test(su.nonce_ref) && su.grant_id === s1.grant, su);
const rawNonce = st.match(/Nonce: ([0-9a-f]{32})/)[1];
const sigUsed = sign(st, owner.n);
check("audit row holds no signature, raw nonce or statement", !JSON.stringify(row).includes(sigUsed.slice(2, 40)) &&
  !JSON.stringify(row).includes(rawNonce) && !JSON.stringify(row).includes("DeFi Scoring admin step-up"));
check("change, audit row and consumption landed together", (await auditCount()) === before + 1 &&
  (await db.prepare("SELECT status FROM step_up_grants WHERE id = ?").bind(s1.grant).first()).status === "consumed");

// Replay.
const s2 = await stepUp(owner, "roles.revoke", { assignment_id: assignmentId }, {});
r = await direct(handleAdminRoleRevoke, "/api/admin/roles/assignments/x/revoke", { cookie: owner.cookie, method: "POST", body: { reason: "fixture revoke", step_up_grant: s2.grant } }, assignmentId);
check("roles.revoke with its own grant succeeds", r.status === 200 && (await assignments(customer.id)) === 0, r.json);
before = await auditCount();
r = await direct(handleAdminRoleGrant, "/api/admin/roles/assignments", { cookie: owner.cookie, method: "POST", body: grantBody(customer.id, "analyst", { step_up_grant: s1.grant }) });
check("replayed grant refused (grant_consumed), nothing written", r.status === 403 && r.json.reason === "grant_consumed" &&
  (await assignments(customer.id)) === 0 && (await auditCount()) === before, r.json);

// Cross-action.
const s3 = await stepUp(owner, "roles.revoke", { assignment_id: "a_fixture" }, {});
r = await direct(handleAdminRoleGrant, "/api/admin/roles/assignments", { cookie: owner.cookie, method: "POST", body: grantBody(customer.id, "analyst", { step_up_grant: s3.grant }) });
check("grant for another action refused (grant_action_mismatch)", r.status === 403 && r.json.reason === "grant_action_mismatch", r.json);

// Altered payload after proof.
const s4 = await stepUp(owner, "roles.grant", { principal_id: customer.id }, grantPayload("analyst"));
r = await direct(handleAdminRoleGrant, "/api/admin/roles/assignments", { cookie: owner.cookie, method: "POST", body: grantBody(customer.id, "auditor", { step_up_grant: s4.grant }) });
check("payload changed after proof refused (grant_payload_mismatch)", r.status === 403 && r.json.reason === "grant_payload_mismatch" && (await assignments(customer.id)) === 0, r.json);
r = await direct(handleAdminRoleGrant, "/api/admin/roles/assignments", { cookie: owner.cookie, method: "POST", body: grantBody(other.id, "analyst", { step_up_grant: s4.grant }) });
check("target changed after proof refused (grant_payload_mismatch)", r.status === 403 && r.json.reason === "grant_payload_mismatch", r.json);

// Another principal.
r = await direct(handleAdminRoleGrant, "/api/admin/roles/assignments", { cookie: owner2.cookie, method: "POST", body: grantBody(customer.id, "analyst", { step_up_grant: s4.grant }) });
check("another principal's grant refused (grant_principal_mismatch)", r.status === 403 && r.json.reason === "grant_principal_mismatch", r.json);
const c5 = await direct(handleAdminStepUpChallenge, "/api/admin/step-up/challenge", { cookie: owner.cookie, method: "POST", body: { action: "roles.grant", resource: { principal_id: other.id }, payload: grantPayload("analyst") } });
r = await direct(handleAdminStepUpVerify, "/api/admin/step-up/verify", { cookie: owner2.cookie, method: "POST", body: { challenge_id: c5.json.challenge_id, signature: sign(c5.json.statement, owner2.n) } });
check("another principal cannot verify my challenge", r.status === 403 && r.json.error === "challenge_principal_mismatch", r.json);
r = await direct(handleAdminStepUpVerify, "/api/admin/step-up/verify", { cookie: owner.cookie, method: "POST", body: { challenge_id: c5.json.challenge_id, signature: sign(c5.json.statement, owner2.n) } });
check("signature by another key refused (signature_mismatch)", r.status === 403 && r.json.error === "signature_mismatch", r.json);
r = await direct(handleAdminStepUpVerify, "/api/admin/step-up/verify", { cookie: owner.cookie, method: "POST", body: { challenge_id: c5.json.challenge_id, signature: sign(c5.json.statement.replace("roles.grant", "roles.revoke"), owner.n) } });
check("signature over an edited statement refused", r.status === 403 && r.json.error === "signature_mismatch", r.json);
r = await direct(handleAdminStepUpVerify, "/api/admin/step-up/verify", { cookie: owner.cookie, method: "POST", body: { challenge_id: c5.json.challenge_id, signature: "0xzz" } });
check("malformed signature refused", r.status === 400 && r.json.error === "malformed_signature", r.json);
// Cancel keeps the form recoverable: a new challenge can be requested.
r = await direct(handleAdminStepUpCancel, "/api/admin/step-up/cancel", { cookie: owner.cookie, method: "POST", body: { challenge_id: c5.json.challenge_id } });
const afterCancel = await direct(handleAdminStepUpVerify, "/api/admin/step-up/verify", { cookie: owner.cookie, method: "POST", body: { challenge_id: c5.json.challenge_id, signature: sign(c5.json.statement, owner.n) } });
check("cancelled challenge cannot be verified", r.json.cancelled === true && afterCancel.status === 409 && afterCancel.json.error === "challenge_cancelled", afterCancel.json);
const s6 = await stepUp(owner, "roles.grant", { principal_id: other.id }, grantPayload("analyst"));
check("a new challenge after cancel works", typeof s6.grant === "string");
r = await direct(handleAdminStepUpVerify, "/api/admin/step-up/verify", { cookie: owner.cookie, method: "POST", body: { challenge_id: s6.challenge.json.challenge_id, signature: sign(s6.challenge.json.statement, owner.n) } });
check("a challenge verifies once", r.status === 409 && r.json.error === "challenge_verified", r.json);

// Expiry at the boundary (server clock only).
const T0 = 1_900_000_000_000;
const ownerUser = await db.prepare("SELECT * FROM users WHERE id = ?").bind(owner.id).first();
const ch = await issueChallenge(env, { principal: ownerUser, action: "roles.grant", resource: { principal_id: "u9" }, payload: grantPayload("analyst"), now: T0 });
check("challenge expired exactly at its expiry", (await errCode(() => verifyChallenge(env, { principal: ownerUser, challengeId: ch.challengeId, signature: sign(ch.statement, owner.n), now: T0 + CHALLENGE_TTL_MS }))) === "challenge_expired");
const g = await verifyChallenge(env, { principal: ownerUser, challengeId: ch.challengeId, signature: sign(ch.statement, owner.n), now: T0 + CHALLENGE_TTL_MS - 1 });
check("challenge valid 1 ms before expiry", g.grantId === ch.challengeId && g.expiresAt === T0 + CHALLENGE_TTL_MS - 1 + FIXTURE_FRESHNESS_MS);
const at = (now) => checkStepUp(env, { principal: ownerUser, action: "roles.grant", resource: { principal_id: "u9" }, payload: grantPayload("analyst"), grantId: g.grantId, now });
check("grant fresh 1 ms before its window ends", (await at(g.expiresAt - 1)).ok === true);
check("grant expired exactly at its window end", (await at(g.expiresAt)).body.reason === "grant_expired");
// S08-24: an expired grant cannot authorize a different proposed change
// either, and a change it does not cover is refused even while it is fresh.
{
  const other = (now, payload, resource = { principal_id: "u9" }) => checkStepUp(env, { principal: ownerUser, action: "roles.grant", resource, payload, grantId: g.grantId, now });
  const late = await other(g.expiresAt + 1, grantPayload("auditor"));
  check("expired grant + different payload → refused", late.ok !== true && ["grant_expired", "grant_payload_mismatch"].includes(late.body.reason), late.body);
  const lateTarget = await other(g.expiresAt + 1, grantPayload("analyst"), { principal_id: "u10" });
  check("expired grant + different target → refused", lateTarget.ok !== true && ["grant_expired", "grant_payload_mismatch"].includes(lateTarget.body.reason), lateTarget.body);
  const fresh = await other(g.expiresAt - 1, grantPayload("auditor"));
  check("fresh grant + different payload → grant_payload_mismatch (freshness never widens scope)", fresh.ok !== true && fresh.body.reason === "grant_payload_mismatch", fresh.body);
}

// Concurrent consumption: two requests both pass the explanatory check; the
// trigger lets exactly one batch commit.
const s7 = await stepUp(owner, "roles.grant", { principal_id: "u_race" }, grantPayload("analyst"));
const chk = () => checkStepUp(env, { principal: ownerUser, action: "roles.grant", resource: { principal_id: "u_race" }, payload: grantPayload("analyst"), grantId: s7.grant });
const [k1, k2] = [await chk(), await chk()];
const note = (id) => db.prepare("INSERT INTO admin_notes (id, user_id, author_id, body, created_at, updated_at) VALUES (?, ?, ?, 'race', 0, 0)").bind(id, customer.id, owner.id);
const commit = (k, id) => commitAudited(env, buildAuditRow(env, { actor: ownerUser, action: "user.note", targetId: customer.id, after: { note_added: true }, stepUp: k.audit }), [k.consume(db, id), note(id)]);
const race = await Promise.allSettled([commit(k1, "race1"), commit(k2, "race2")]);
const notes = (await db.prepare("SELECT COUNT(*) n FROM admin_notes WHERE body = 'race'").first()).n;
check("concurrent use of one grant: exactly one change commits", k1.ok && k2.ok && race.filter((x) => x.status === "fulfilled").length === 1 && notes === 1, race.map((x) => x.reason && x.reason.code));
check("the losing batch reports step_up_required (403), not audit_unavailable",
  race.find((x) => x.status === "rejected").reason instanceof AuditError && race.find((x) => x.status === "rejected").reason.code === "step_up_required");

// The trigger is the authority even if a caller skips checkStepUp.
const s8 = await stepUp(owner, "roles.grant", { principal_id: "u_t" }, grantPayload("analyst"));
check("trigger refuses a consumption with another digest",
  /step_up_grant_invalid/.test(await errCode(() => db.prepare("INSERT INTO step_up_consumptions (grant_id, principal_id, action, payload_digest, consumed_at) VALUES (?, ?, 'roles.grant', 'deadbeef', ?)").bind(s8.grant, owner.id, Date.now()).run()) || ""));
check("trigger refuses a consumption by another principal",
  /step_up_grant_invalid/.test(await errCode(() => db.prepare("INSERT INTO step_up_consumptions (grant_id, principal_id, action, payload_digest, consumed_at) VALUES (?, ?, 'roles.grant', ?, ?)").bind(s8.grant, owner2.id, payloadDigest("roles.grant", { principal_id: "u_t" }, grantPayload("analyst")), Date.now()).run()) || ""));
check("grant binding columns are immutable",
  /step_up_binding_immutable/.test(await errCode(() => db.prepare("UPDATE step_up_grants SET payload_digest = 'x' WHERE id = ?").bind(s8.grant).run()) || ""));

// User PATCH: the admin flag is a role grant; suspension is routine.
r = await call(`/api/admin/users/${other.id}`, { cookie: owner.cookie, method: "PATCH", body: { is_admin: true, reason: "fixture" } });
check("PATCH is_admin without a grant → 403 step_up_required", r.status === 403 && r.json.error === "step_up_required", r.json);
const s9 = await stepUp(owner, "users.admin_flag", { user_id: other.id }, { is_admin: true });
r = await call(`/api/admin/users/${other.id}`, { cookie: owner.cookie, method: "PATCH", body: { is_admin: false, reason: "fixture", step_up_grant: s9.grant } });
check("PATCH is_admin with a grant for the opposite value refused", r.status === 403 && r.json.reason === "grant_payload_mismatch", r.json);
// Someone who holds both permissions, as the legacy flag does, still confirms one change at a time.
await db.prepare("INSERT INTO role_assignments (id, principal_id, role_id, status, granted_by, granted_at, expires_at, reason) VALUES ('fx_both', ?, 'support', 'active', 'fixture', 1, NULL, 'fixture')").bind(owner.id).run();
for (const step_up_grant of [undefined, s9.grant]) {
  r = await call(`/api/admin/users/${other.id}`, { cookie: owner.cookie, method: "PATCH", body: { is_admin: true, suspended: true, reason: "fixture", step_up_grant } });
  check(`a suspension cannot travel with a confirmed admin change (${step_up_grant ? "with" : "without"} a grant)`,
    r.status === 400 && r.json.error === "one_change_per_confirmation" && (await db.prepare("SELECT suspended_at AS s FROM users WHERE id = ?").bind(other.id).first()).s === null, r.json);
}
await db.prepare("DELETE FROM role_assignments WHERE id = 'fx_both'").run();
r = await call(`/api/admin/users/${other.id}`, { cookie: owner.cookie, method: "PATCH", body: { is_admin: true, reason: "fixture" }, headers: { "x-step-up-grant": s9.grant } });
const flagRow = await db.prepare("SELECT step_up_json FROM admin_audit_log WHERE action = 'user.patch' AND target_id = ? ORDER BY created_at DESC LIMIT 1").bind(other.id).first();
check("PATCH is_admin with a grant (header) succeeds and is audited with step-up", r.status === 200 && flagRow && JSON.parse(flagRow.step_up_json).method_class === "wallet_signature", [r.json, flagRow]);
r = await call(`/api/admin/users/${customer.id}`, { cookie: support.cookie, method: "PATCH", body: { suspended: false, reason: "fixture" } });
check("routine PATCH (suspension) unaffected by step-up", r.status === 200, r.json);

// Audit chain still verifies with step-up rows, and step_up_json is covered by the hash.
const rows = (await db.prepare("SELECT * FROM admin_audit_log WHERE chain_seq IS NOT NULL ORDER BY chain_seq").all()).results;
check("audit chain verifies with step-up rows", verifyAuditChain(rows).ok, verifyAuditChain(rows).problems);
const tampered = rows.map((x) => (x.step_up_json ? { ...x, step_up_json: x.step_up_json.replace("wallet_signature", "none") } : x));
check("editing step_up_json breaks the chain", !verifyAuditChain(tampered).ok);

// Mechanism disabled: sensitive actions fail closed, routine actions unaffected.
env.STEP_UP_METHODS = "none";
r = await direct(handleAdminRoleGrant, "/api/admin/roles/assignments", { cookie: owner.cookie, method: "POST", body: grantBody(other.id, "analyst", { step_up_grant: s6.grant }) });
check("mechanism disabled: roles.grant fails closed even with a verified grant", r.status === 403 && r.json.error === "step_up_unavailable", r.json);
r = await direct(handleAdminStepUpChallenge, "/api/admin/step-up/challenge", { cookie: owner.cookie, method: "POST", body: { action: "roles.grant", resource: { principal_id: other.id }, payload: grantPayload("analyst") } });
check("mechanism disabled: no challenge issued", r.status === 403 && r.json.error === "step_up_unavailable", r.json);
r = await call(`/api/admin/users/${other.id}`, { cookie: owner.cookie, method: "PATCH", body: { is_admin: false, reason: "fixture" } });
check("mechanism disabled: admin flag change fails closed", r.status === 403 && r.json.error === "step_up_unavailable", r.json);
r = await call(`/api/admin/users/${customer.id}`, { cookie: support.cookie, method: "PATCH", body: { note: "routine note" } });
check("mechanism disabled: routine note unaffected", r.status === 200, r.json);
delete env.STEP_UP_METHODS;

// Freshness window unset (the owner has not decided it): fail closed, the
// same way as a disabled mechanism. No state below writes anything.
{
  // The role handler nests the step-up body under `reason`; the step-up handlers answer it flat.
  const reasonOf = (j) => (j && typeof j.reason === "object" && j.reason ? j.reason.reason : j && j.reason);
  const s10 = await stepUp(owner, "roles.grant", { principal_id: customer.id }, grantPayload("auditor"));
  const pending = await direct(handleAdminStepUpChallenge, "/api/admin/step-up/challenge", { cookie: owner.cookie, method: "POST", body: { action: "roles.grant", resource: { principal_id: other.id }, payload: grantPayload("analyst") } });
  delete env.STEP_UP_FRESHNESS_MS;
  const beforeUnset = await auditCount(), assignedBefore = await assignments(customer.id);
  r = await direct(handleAdminStepUpChallenge, "/api/admin/step-up/challenge", { cookie: owner.cookie, method: "POST", body: { action: "roles.grant", resource: { principal_id: other.id }, payload: grantPayload("analyst") } });
  check("freshness unset: no challenge issued (403 step_up_unavailable, freshness_unset)", r.status === 403 && r.json.error === "step_up_unavailable" && r.json.reason === "freshness_unset", r.json);
  r = await direct(handleAdminStepUpVerify, "/api/admin/step-up/verify", { cookie: owner.cookie, method: "POST", body: { challenge_id: pending.json.challenge_id, signature: sign(pending.json.statement, owner.n) } });
  check("freshness unset: an outstanding challenge cannot be verified", r.status === 403 && r.json.error === "step_up_unavailable" && r.json.reason === "freshness_unset", r.json);
  check("… and stays a challenge (no grant minted)", (await db.prepare("SELECT status FROM step_up_grants WHERE id = ?").bind(pending.json.challenge_id).first()).status === "challenged");
  r = await direct(handleAdminRoleGrant, "/api/admin/roles/assignments", { cookie: owner.cookie, method: "POST", body: grantBody(customer.id, "auditor", { step_up_grant: s10.grant }) });
  check("freshness unset: a grant verified earlier is refused (fail closed)", r.status === 403 && r.json.error === "step_up_unavailable" && reasonOf(r.json) === "freshness_unset", r.json);
  r = await direct(handleAdminRoleGrant, "/api/admin/roles/assignments", { cookie: owner.cookie, method: "POST", body: grantBody(customer.id, "auditor") });
  check("freshness unset: a request without a grant gets the same refusal", r.status === 403 && r.json.error === "step_up_unavailable", r.json);
  r = await call(`/api/admin/users/${other.id}`, { cookie: owner.cookie, method: "PATCH", body: { is_admin: false, reason: "fixture" } });
  check("freshness unset: admin flag change fails closed", r.status === 403 && r.json.error === "step_up_unavailable", r.json);
  check("freshness unset: nothing written by any refusal", (await auditCount()) === beforeUnset && (await assignments(customer.id)) === assignedBefore);
  check("freshness unset: the earlier grant is still verified, not consumed", (await db.prepare("SELECT status FROM step_up_grants WHERE id = ?").bind(s10.grant).first()).status === "verified");
  r = await call(`/api/admin/users/${customer.id}`, { cookie: support.cookie, method: "PATCH", body: { note: "routine note while unset" } });
  check("freshness unset: routine actions unaffected", r.status === 200, r.json);
  const quiet = await checkStepUp(env, { principal: ownerUser, action: "users.read", resource: {}, payload: {} });
  check("freshness unset: a routine action is not required to step up", quiet.required === false);
  env.STEP_UP_FRESHNESS_MS = "not-a-number";
  r = await direct(handleAdminRoleGrant, "/api/admin/roles/assignments", { cookie: owner.cookie, method: "POST", body: grantBody(customer.id, "auditor", { step_up_grant: s10.grant }) });
  check("freshness invalid: treated as unset", r.status === 403 && reasonOf(r.json) === "freshness_unset", r.json);
  // Once a value is set again the earlier grant is judged by its own expiry.
  env.STEP_UP_FRESHNESS_MS = String(FIXTURE_FRESHNESS_MS);
  r = await direct(handleAdminRoleGrant, "/api/admin/roles/assignments", { cookie: owner.cookie, method: "POST", body: grantBody(customer.id, "auditor", { step_up_grant: s10.grant }) });
  check("value set again: the unexpired grant works once", r.status === 201, r.json);
  // A grant keeps the window it was verified under: changing the setting does not extend it.
  const s11 = await stepUp(owner, "roles.grant", { principal_id: "u_win" }, grantPayload("analyst"));
  const g11 = await db.prepare("SELECT * FROM step_up_grants WHERE id = ?").bind(s11.grant).first();
  env.STEP_UP_FRESHNESS_MS = String(FIXTURE_FRESHNESS_MS * 10);
  const late = await checkStepUp(env, { principal: ownerUser, action: "roles.grant", resource: { principal_id: "u_win" }, payload: grantPayload("analyst"), grantId: s11.grant, now: g11.grant_expires_at });
  check("raising the window later does not extend an issued grant", late.ok !== true && late.body.reason === "grant_expired" && g11.freshness_ms === FIXTURE_FRESHNESS_MS, late.body);
  env.STEP_UP_FRESHNESS_MS = String(FIXTURE_FRESHNESS_MS);
}

// Rollout per class: with only `roles` enforced, others pass through untouched.
env.STEP_UP_ENFORCE = "roles";
check("per-class rollout: role grants enforced", (await checkStepUp(env, { principal: ownerUser, action: "roles.grant", resource: {}, payload: {} })).required === true);
check("per-class rollout: routing not yet enforced", (await checkStepUp(env, { principal: ownerUser, action: "traffic.allocate", resource: {}, payload: {} })).required === false);
env.STEP_UP_ENFORCE = "";
r = await direct(handleAdminRoleGrant, "/api/admin/roles/assignments", { cookie: owner.cookie, method: "POST", body: grantBody(other.id, "auditor") });
check("enforcement off: roles.grant behaves as before (#239)", r.status === 201, r.json);

check("StepUpError carries an HTTP status", new StepUpError("x").status === 403);

const failed = results.filter((x) => !x.ok);
console.log(`\nstep-up: ${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
