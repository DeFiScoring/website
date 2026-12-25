// Session 08 queue acceptance over the composed admin stack (#357 → #360):
//   S08-013 a signed-in customer cannot obtain an administrative role;
//   S08-015 a routing step-up grant is bound to one policy revision and diff;
//   S08-016 an expired or consumed grant is refused with an honest reason;
//   S08-018 after the operator changes (recovery), a retired credential stays
//           retired and new credential work needs a fresh, bound approval;
//   S08-019 every audit row the run writes carries actor, role, reason,
//           outcome, time and chain position; mutations carry before/after;
//   S08-020 no audit row carries a secret value or an endpoint locator.
// Real handlers and modules, the D1 shim, fake values generated at runtime.
// Offline: fetch is replaced and asserted unused.
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { randomBytes } from "node:crypto";
import { D1, KV } from "./d1.mjs";
import worker from "../worker/index.js";
import { eip191Digest } from "../worker/lib/auth.js";
import { requirePrincipal } from "../worker/lib/admin.js";
import { verifyAuditChain } from "../worker/lib/audit.js";
import { issueChallenge, verifyChallenge, checkStepUp } from "../worker/lib/step-up.js";
import { addCredential, verifyCredential, activateCredential, retireCredential } from "../worker/lib/chain/credentials.js";
import { handleAdminRoleGrant } from "../worker/handlers/admin/roles.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 500)));
}
let fetched = 0;
globalThis.fetch = async () => { fetched++; throw new Error("network disabled"); };
async function code(fn) { try { await fn(); return null; } catch (e) { return e.code && !String(e.code).startsWith("ERR_") ? e.code : String(e.message); } }

const fake = (tag) => "fixture-" + tag + "-" + randomBytes(12).toString("hex");
const V1 = fake("v1"), V2 = fake("v2"), V3 = fake("v3");
const ORIGIN = "https://defiscoring.com";
const NET = "eip155:999999201", G = "0x" + "33".repeat(32);
const LOCATOR_HOST = "rpc-s08.fixture.example";
const env = {
  HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new KV(), SESSION_HMAC_KEY: "test-session-key",
  ALLOWED_ORIGINS: ORIGIN, AUDIT_ENV: "test", AUTHZ_MODE: "roles",
  // Step-up freshness is an owner decision (#242) with no default; a fixture value here.
  STEP_UP_FRESHNESS_MS: "300000",
  FIXTURE_S08_V1: V1, FIXTURE_S08_V2: V2, FIXTURE_S08_V3: V3, fixture_s08: `https://${LOCATOR_HOST}/rpc`,
};
const envSU = { ...env, STEP_UP_ENFORCE: "all" };
const db = env.HEALTH_DB;
const ctx = { waitUntil() {} };
const run = (sql, ...b) => db.prepare(sql).bind(...b).run();
const keyFor = (n) => new Uint8Array(32).fill(n);
const addrFor = (n) => "0x" + Buffer.from(keccak_256(secp256k1.getPublicKey(keyFor(n), false).slice(1))).toString("hex").slice(-40);
const sign = (msg, n) => { const s = secp256k1.sign(eip191Digest(msg), keyFor(n)); return "0x" + Buffer.from(s.toCompactRawBytes()).toString("hex") + (27 + s.recovery).toString(16).padStart(2, "0"); };
const iso = (d) => new Date(d).toISOString().replace(/\.\d{3}Z$/, "Z");
const req = (path, { cookie, method = "GET", body } = {}) => new Request(ORIGIN + path, {
  method, headers: { origin: ORIGIN, ...(cookie ? { cookie } : {}), ...(body ? { "content-type": "application/json" } : {}) },
  body: body ? JSON.stringify(body) : undefined,
});
const call = async (path, opts) => { const r = await worker.fetch(req(path, opts), env, ctx); const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch {} return { status: r.status, json: j }; };
async function signIn(n) {
  const address = addrFor(n);
  const nonce = (await call("/api/auth/nonce?address=" + address)).json;
  const msg = ["defiscoring.com wants you to sign in with your Ethereum account:", nonce.address_checksum, "", "Sign in to DeFi Scoring.", "",
    "URI: https://defiscoring.com/", "Version: 1", "Chain ID: 1", "Nonce: " + nonce.nonce, "Issued At: " + iso(Date.now())].join("\n");
  const r = await worker.fetch(req("/api/auth/verify", { method: "POST", body: { message: msg, signature: sign(msg, n) } }), env, ctx);
  const id = (await db.prepare("SELECT id FROM users WHERE primary_wallet = ?").bind(address).first()).id;
  return { n, id, cookie: (r.headers.get("set-cookie") || "").split(";")[0] };
}
const assign = (p, role) => run(`INSERT INTO role_assignments (id, principal_id, role_id, scope_json, status, granted_by, granted_at, expires_at, reason)
   VALUES (?, ?, ?, NULL, 'active', 'fixture', ?, NULL, 'fixture')`, "fx_" + role + "_" + p.id.slice(-6), p.id, role, Date.now() - 10);
const authOf = (p, e = env) => requirePrincipal(req("/x", { cookie: p.cookie }), e);
async function grant(p, e, action, resource, payload, { now } = {}) {
  const auth = await authOf(p, e);
  const c = await issueChallenge(e, { principal: auth.user, action, resource, payload, ...(now ? { now } : {}) });
  return (await verifyChallenge(e, { principal: auth.user, challengeId: c.challengeId, signature: sign(c.statement, p.n), ...(now ? { now } : {}) })).grantId;
}
const rolesOf = async (id) => (await db.prepare("SELECT role_id, status FROM role_assignments WHERE principal_id = ?").bind(id).all()).results;

await run(`INSERT INTO chains (id, family, expected_network_id, expected_genesis_hash, native_unit, created_at, updated_at) VALUES ('fx-s08','evm',?,?,'FXS',0,0)`, NET, G);
await run(`INSERT INTO providers (id, name, kind, owner_class, created_at, updated_at) VALUES ('p-s08','p-s08','https_rpc','designated_owner',0,0)`);
await run(`INSERT INTO provider_endpoints (id, provider_id, chain_id, locator_ref, priority, enrollment_state, traffic_bps, observed_network_id, observed_genesis_hash, last_verification, created_at, updated_at)
           VALUES ('ES08','p-s08','fx-s08','bind:fixture_s08',1,'serving',10000,?,?,'pass',0,0)`, NET, G);
const probe = async () => ({ ok: true, networkId: NET });

const OWNER = await signIn(0xd1), OPERATOR = await signIn(0xd2), CUSTOMER = await signIn(0xd3), RECOVERED = await signIn(0xd4);
await assign(OWNER, "owner");
// The node operator who publishes routing and rotates credentials is a Super Admin (`owner`): owner
// decisions on #214 (2026-12-10: "`infra_operator` loses ... `credentials.rotate`"; 2026-12-13:
// "publishing a routing revision and draining are Super Admin only, behind step-up").
await assign(OPERATOR, "owner");

// ===== S08-013 ==========================================================================
for (const role of ["owner", "infra_operator", "auditor"]) {
  const r = await handleAdminRoleGrant(req("/api/admin/roles/assignments", { cookie: CUSTOMER.cookie, method: "POST", body: { principal_id: CUSTOMER.id, role_id: role, reason: "self" } }), env);
  check(`S08-013: a signed-in customer cannot grant themselves ${role} (${r.status}, not 2xx)`, r.status >= 400 && r.status !== 401);
}
check("S08-013: the customer holds no role after the attempts", (await rolesOf(CUSTOMER.id)).length === 0, await rolesOf(CUSTOMER.id));
const direct = (p) => call("/api/admin/nodes", { cookie: p.cookie });
const custOps = await direct(CUSTOMER);
check("S08-013: a customer session reads Not found on an operations route, not data", (custOps.status === 404 || custOps.status === 403) && !(custOps.json && custOps.json.endpoints), custOps.status);
// S08-N29: the console needs owner class and hosting to word the fleet honestly.
const opsList = await direct(OPERATOR);
const row = opsList.json && opsList.json.endpoints && opsList.json.endpoints.find((x) => x.provider_id === "p-s08");
check("S08-N29: the nodes list carries the provider's owner_class and the endpoint's hosting (null = not recorded)",
  opsList.status === 200 && row && row.owner_class === "designated_owner" && "hosting" in row && row.hosting === null && !("locator_ref" in row), { status: opsList.status, row });

// ===== #214 node reads, through the Worker ==================================================
{
  const nodes = (id = "", opts = {}) => call("/api/admin/nodes" + id, { cookie: OPERATOR.cookie, ...opts });
  const one = await nodes("/ES08");
  check("#214: the detail route answers one endpoint with its state and history", one.status === 200 && one.json.endpoint.id === "ES08" && one.json.endpoint.state === "serving" && Array.isArray(one.json.history), one);
  const raw = JSON.stringify([one.json, opsList.json]);
  check("#214: neither read carries the locator reference, its host or a secret", !/locator|bind:|FIXTURE_S08/i.test(raw) && ![LOCATOR_HOST, V1, V2, V3].some((x) => raw.includes(x)), raw.slice(0, 300));
  for (const [what, id] of [["an unknown id", "/nope"], ["a malformed percent escape", "/%E0%A4%A"], ["an encoded slash", "/ES08%2Fretire"]]) {
    const r = await nodes(id);
    check(`#214: ${what} is 404 endpoint_not_found`, r.status === 404 && r.json && r.json.error === "endpoint_not_found", r);
  }
  const cust = await nodes("/ES08", { cookie: CUSTOMER.cookie }), custNone = await nodes("/nope", { cookie: CUSTOMER.cookie });
  check("#214: a customer gets the same refusal for an existing and an unknown endpoint", cust.status === 403 && cust.status === custNone.status && JSON.stringify(cust.json) === JSON.stringify(custNone.json), [cust, custNone]);

  // The changes stay unserved, for the Super Admin too: no grant could be issued for them over HTTP.
  const version = async () => JSON.stringify(await db.prepare("SELECT enrollment_state, traffic_bps, version FROM provider_endpoints WHERE id = 'ES08'").first());
  const before = await version();
  const post = [["register", ""], ...["start-verification", "approve-canary", "increase", "roll-back", "quarantine", "retire"].map((op) => [op, "/ES08/" + op])];
  const served = [];
  for (const [op, id] of post) { const r = await nodes(id, { method: "POST", body: { reason: "fixture" } }); if (r.status < 400 || (r.json && /^step_up|^invalid_transition/.test(r.json.error || ""))) served.push([op, r]); }
  check("#214: register and the six transitions are not served, and change nothing", served.length === 0 && (await version()) === before, served);

  // A database whose registry migrations are not applied: an error, never an empty fleet.
  const old = Object.create(db, { prepare: { value: (sql) => { if (/provider_endpoints/.test(sql)) throw new Error("D1_ERROR: no such table: provider_endpoints"); return db.prepare(sql); } } });
  const miss = await worker.fetch(req("/api/admin/nodes", { cookie: OPERATOR.cookie }), { ...env, HEALTH_DB: old }, ctx);
  const missBody = await miss.text();
  check("#214: without the registry tables the list is 503 registry_unavailable, not an empty list", miss.status === 503 && JSON.parse(missBody).error === "registry_unavailable" && !missBody.includes("endpoints"), missBody);
}

// ===== S08-015 / S08-016 ====================================================================
const authOp = await authOf(OPERATOR, envSU);
const RES = { chain_id: "fx-s08" };
const REV = (revision_id, diff_sha256) => ({ revision_id, expected_active_id: "rev-0", diff_sha256 });
const g1 = await grant(OPERATOR, envSU, "routing.publish", RES, REV("rev-1", "d-aaa"));
const tryUse = (payload, grantId = g1, extra = {}) => checkStepUp(envSU, { principal: authOp.user, action: "routing.publish", resource: RES, payload, grantId, ...extra });
check("S08-015: the grant for revision rev-1 does not serve revision rev-2", (await tryUse(REV("rev-2", "d-aaa"))).body?.reason === "grant_payload_mismatch");
check("S08-015: the grant for rev-1 does not serve rev-1 with a different diff", (await tryUse(REV("rev-1", "d-bbb"))).body?.reason === "grant_payload_mismatch");
check("S08-015: the grant for rev-1 does not serve another chain", (await checkStepUp(envSU, { principal: authOp.user, action: "routing.publish", resource: { chain_id: "fx-other" }, payload: REV("rev-1", "d-aaa"), grantId: g1 })).body?.reason === "grant_payload_mismatch");
check("S08-015: the grant does not serve another routing action", (await checkStepUp(envSU, { principal: authOp.user, action: "traffic.allocate", resource: RES, payload: REV("rev-1", "d-aaa"), grantId: g1 })).body?.reason === "grant_action_mismatch");
const okUse = await tryUse(REV("rev-1", "d-aaa"));
check("S08-015: the exact revision, diff and chain is accepted", okUse.ok === true);
await okUse.consume(db, "req-s08-1").run();
check("S08-016: a consumed grant is refused as grant_consumed, not as a generic error", (await tryUse(REV("rev-1", "d-aaa"))).body?.reason === "grant_consumed");
const g2 = await grant(OPERATOR, envSU, "routing.publish", RES, REV("rev-3", "d-ccc"));
const late = await tryUse(REV("rev-3", "d-ccc"), g2, { now: Date.now() + 60 * 60 * 1000 });
check("S08-016: an expired grant is refused as grant_expired, with a 403 and the action named", late.body?.reason === "grant_expired" && late.status === 403 && late.body?.action === "routing.publish", late.body);
check("S08-016: a refusal never carries the grant's nonce or signature", !/nonce"\s*:\s*"[^"]|signature/i.test(JSON.stringify(late.body)));

// ===== S08-018 ============================================================================
const auth0 = await authOf(OPERATOR);
await addCredential(env, auth0, { endpointId: "ES08", ref: "cred:s08.v1", secretName: "FIXTURE_S08_V1", envClass: "fixture" }, { reason: "first key", request: req("/x") });
await verifyCredential(env, auth0, "cred:s08.v1", { probe, reason: "verify v1", request: req("/x") });
await activateCredential(env, auth0, "cred:s08.v1", { reason: "activate v1", request: req("/x") });
await addCredential(env, auth0, { endpointId: "ES08", ref: "cred:s08.v2", secretName: "FIXTURE_S08_V2", envClass: "fixture" }, { reason: "rotate", request: req("/x") });
await verifyCredential(env, auth0, "cred:s08.v2", { probe, reason: "verify v2", request: req("/x") });
await activateCredential(env, auth0, "cred:s08.v2", { reason: "activate v2", request: req("/x") });
await retireCredential(env, auth0, "cred:s08.v1", { reason: "end overlap", request: req("/x") });
// Recovery: the operator's role ends; a new operator takes over.
await run("UPDATE role_assignments SET status = 'revoked', revoked_by = 'fixture', revoked_at = ? WHERE principal_id = ?", Date.now(), OPERATOR.id);
await assign(RECOVERED, "owner");
const authR = await authOf(RECOVERED, envSU);
// Each request re-resolves the principal: a context captured before the role ended is not reused.
const reAuth0 = await authOf(OPERATOR);
check("S08-018: the former operator's session is refused credentials.rotate after the role ends", (await code(() => addCredential(env, reAuth0, { endpointId: "ES08", ref: "cred:s08.y", secretName: "FIXTURE_S08_V3", envClass: "fixture" }, { reason: "y", request: req("/x") }))) === "forbidden");
check("S08-018: the recovered operator cannot reactivate the retired reference", (await code(() => activateCredential(envSU, authR, "cred:s08.v1", { reason: "bring back", request: req("/x") }))) === "invalid_transition");
check("S08-018: new credential work by the recovered operator needs a fresh approval (step-up required)", (await code(() => addCredential(envSU, authR, { endpointId: "ES08", ref: "cred:s08.v3", secretName: "FIXTURE_S08_V3", envClass: "fixture" }, { reason: "new key", request: req("/x") }))) === "step_up_required");
const gWrong = await grant(RECOVERED, envSU, "credentials.rotate", { credential_ref: "cred:s08.v1", endpoint_id: "ES08" }, { kind: "add", ref: "cred:s08.v1", secret_name: "FIXTURE_S08_V1", env_class: "fixture", expires_at: null });
check("S08-018: an approval for re-adding the retired reference cannot be spent on a different reference", (await code(() => addCredential(envSU, authR, { endpointId: "ES08", ref: "cred:s08.v3", secretName: "FIXTURE_S08_V3", envClass: "fixture" }, { reason: "new key", request: req("/x"), stepUpGrant: gWrong }))) === "step_up_required");
check("S08-018: re-adding the retired reference itself is refused (credential_exists)", (await code(() => addCredential(envSU, authR, { endpointId: "ES08", ref: "cred:s08.v1", secretName: "FIXTURE_S08_V1", envClass: "fixture" }, { reason: "re-add", request: req("/x"), stepUpGrant: gWrong }))) === "credential_exists");
const gRight = await grant(RECOVERED, envSU, "credentials.rotate", { credential_ref: "cred:s08.v3", endpoint_id: "ES08" }, { kind: "add", ref: "cred:s08.v3", secret_name: "FIXTURE_S08_V3", env_class: "fixture", expires_at: null });
check("S08-018: with its own bound approval the recovered operator can add a new reference", (await code(() => addCredential(envSU, authR, { endpointId: "ES08", ref: "cred:s08.v3", secretName: "FIXTURE_S08_V3", envClass: "fixture" }, { reason: "new key", request: req("/x"), stepUpGrant: gRight }))) === null);
const states = Object.fromEntries((await db.prepare("SELECT ref, state FROM chain_credentials").all()).results.map((r) => [r.ref, r.state]));
check("S08-018: end state: v1 retired, v2 active, v3 pending verification", states["cred:s08.v1"] === "retired" && states["cred:s08.v2"] === "active" && states["cred:s08.v3"] === "pending_verification", states);

// ===== S08-019 / S08-020 ====================================================================
const rows = (await db.prepare("SELECT * FROM admin_audit_log ORDER BY chain_seq").all()).results;
check("S08-019: the run wrote audit rows for every credential change (8 changes)", rows.filter((r) => r.action === "credential.change").length === 8, rows.map((r) => r.action));
const missing = rows.filter((r) => !r.actor_id || !r.actor_role || !(r.reason && r.reason.trim()) || !r.created_at || r.chain_seq == null || !r.outcome || !r.row_hash);
check("S08-019: every row carries actor, actor role, reason, outcome, time, chain position and hash", rows.length > 0 && missing.length === 0, missing.map((r) => ({ id: r.id, action: r.action, actor_role: r.actor_role, reason: r.reason, outcome: r.outcome })));
const muts = rows.filter((r) => r.outcome === "succeeded");
check("S08-019: every succeeded mutation records an after snapshot, and a before snapshot where something existed", muts.length > 0 && muts.every((r) => r.after_json && JSON.parse(r.after_json).kind && (JSON.parse(r.after_json).kind === "add" ? r.before_json == null || r.before_json === "null" : !!r.before_json)), muts.map((r) => [r.target_id, r.before_json, r.after_json]));
check("S08-019: stepped-up mutations record the step-up method and grant, never the signature", rows.filter((r) => r.step_up_json).every((r) => { const s = JSON.parse(r.step_up_json); return s.method_class && s.grant_id && !("signature" in s) && !("nonce" in s); }) && rows.some((r) => r.step_up_json));
const v = verifyAuditChain(rows);
check("S08-019: the audit chain verifies over the whole run", v.ok === true, v);
const dump = JSON.stringify(rows);
check("S08-020: no audit row carries a secret value, a secret name's value, or the endpoint locator", ![V1, V2, V3].some((x) => dump.includes(x)) && !dump.includes(LOCATOR_HOST) && !dump.includes("fixture_s08\""));

check("no network request was attempted", fetched === 0, fetched);
const failed = results.filter((r) => !r.ok).length;
console.log(`\nadmin-acceptance-s08: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
