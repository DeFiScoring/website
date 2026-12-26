// #238: the verified identity link in D1, through the real router.
//
// A synthetic authenticator (keys made here) registers and signs. Every
// principal is a fixture; record references are "test-record-…". No network.
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { D1, KV } from "./d1.mjs";
import { eip191Digest, readCookie, verifySessionToken } from "../worker/lib/auth.js";
import worker from "../worker/index.js";
import { verifyAuditChain } from "../worker/lib/audit.js";
import { decodeCbor, relyingParty, b64u } from "../worker/lib/passkey.js";
import { runRestoreGuards } from "../worker/lib/restore-guard.js";
import { PERMISSIONS, MATRIX, authorize } from "../worker/lib/permissions.js";

const results = [];
function check(name, cond, detail) {
  results.push(!!cond);
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 600)));
}
const ORIGIN = "https://defiscoring.com";
let fetched = 0;
globalThis.fetch = async () => { fetched++; return new Response("network disabled", { status: 599 }); };
const warnings = []; const warn = console.warn; console.warn = (...a) => { warnings.push(a.join(" ")); if (process.env.VERBOSE) warn(...a); };

// The clock moves only when a test moves it.
const realNow = Date.now; let skew = 0; Date.now = () => realNow() + skew;

const keyFor = (n) => new Uint8Array(32).fill(n);
const addrFor = (n) => "0x" + Buffer.from(keccak_256(secp256k1.getPublicKey(keyFor(n), false).slice(1))).toString("hex").slice(-40);
const sign = (msg, n) => { const s = secp256k1.sign(eip191Digest(msg), keyFor(n)); return "0x" + Buffer.from(s.toCompactRawBytes()).toString("hex") + (27 + s.recovery).toString(16).padStart(2, "0"); };
const iso = (d) => new Date(d).toISOString().replace(/\.\d{3}Z$/, "Z");

function newEnv(extra = {}) {
  return { HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new KV(), SESSION_HMAC_KEY: "test-session-key", ALLOWED_ORIGINS: ORIGIN, AUDIT_ENV: "test",
    AUTHZ_MODE: "roles", ADMIN_ROLES_API_ENABLED: "true", STEP_UP_FRESHNESS_MS: "300000", PASSKEY_RP_ID: "defiscoring.com",
    IDENTITY_LINK_OPTION: "passkey", IDENTITY_LINK_LIFETIME_MS: String(86400000), ...extra };   // a fixture lifetime: the real one is an owner decision
}
let env = newEnv();
const db = () => env.HEALTH_DB;
async function call(path, { cookie, method = "GET", body, headers } = {}) {
  // The per-address limit is not what is tested here.
  env.DEFI_CACHE = new KV();
  const r = await worker.fetch(new Request(ORIGIN + path, { method, headers: { origin: ORIGIN, ...(cookie ? { cookie } : {}), ...(body ? { "content-type": "application/json" } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined }), env, { waitUntil() {} });
  const text = await r.text(); let b = null; try { b = JSON.parse(text); } catch { b = { text }; }
  return { status: r.status, body: b, error: b && (b.reason || b.error), cookie: (r.headers.get("set-cookie") || "").split(";")[0] };
}
const post = (path, p, body = {}) => call(path, { cookie: p?.cookie, method: "POST", body });
async function signIn(n) {
  const address = addrFor(n);
  const nonce = (await call("/api/auth/nonce?address=" + address)).body;
  const msg = ["defiscoring.com wants you to sign in with your Ethereum account:", nonce.address_checksum, "", "Sign in to DeFi Scoring.", "",
    "URI: https://defiscoring.com/", "Version: 1", "Chain ID: 1", "Nonce: " + nonce.nonce, "Issued At: " + iso(Date.now())].join("\n");
  const r = await call("/api/auth/verify", { method: "POST", body: { message: msg, signature: sign(msg, n) } });
  const id = (await db().prepare("SELECT id FROM users WHERE primary_wallet = ?").bind(address).first()).id;
  return { n, id, address, cookie: r.cookie, session: verifySessionToken(readCookie(new Request(ORIGIN, { headers: { cookie: r.cookie } })), env.SESSION_HMAC_KEY) };
}
let fx = 0;
const assign = (p, role) => db().prepare("INSERT INTO role_assignments (id, principal_id, role_id, status, granted_by, granted_at, expires_at, reason) VALUES (?, ?, ?, 'active', 'fixture', 1, NULL, 'fixture')").bind("fx" + (++fx), p.id, role).run();
async function stepUp(p, action, resource, payload) {
  const c = await post("/api/admin/step-up/challenge", p, { action, resource, payload });
  if (c.status !== 201) return { ...c, grant: null };
  const v = await post("/api/admin/step-up/verify", p, { challenge_id: c.body.challenge_id, signature: sign(c.body.statement, p.n) });
  return { ...v, grant: v.body.grant_id, statement: c.body.statement };
}

// ---- a synthetic authenticator ---------------------------------------------------
const te = new TextEncoder();
const cat = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };
const sha = async (b) => new Uint8Array(await crypto.subtle.digest("SHA-256", b));
const head = (major, n) => (n < 24 ? [major << 5 | n] : n < 256 ? [major << 5 | 24, n] : [major << 5 | 25, n >> 8, n & 255]);
function cbor(v) {
  if (typeof v === "number") return Uint8Array.from(v >= 0 ? head(0, v) : head(1, -1 - v));
  if (typeof v === "string") { const b = te.encode(v); return cat(Uint8Array.from(head(3, b.length)), b); }
  if (v instanceof Uint8Array) return cat(Uint8Array.from(head(2, v.length)), v);
  return cat(Uint8Array.from(head(5, v.size)), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)]));
}
function der(raw) {
  const int = (b) => { let i = 0; while (i < 31 && b[i] === 0) i++; let v = b.slice(i); if (v[0] & 128) v = cat(Uint8Array.of(0), v); return cat(Uint8Array.of(2, v.length), v); };
  const b = cat(int(raw.slice(0, 32)), int(raw.slice(32)));
  return cat(Uint8Array.of(0x30, b.length), b);
}
async function authenticator(alg = -7) {
  const pair = await crypto.subtle.generateKey(alg === -7 ? { name: "ECDSA", namedCurve: "P-256" } : { name: "Ed25519" }, true, ["sign", "verify"]);
  const pub = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const id = crypto.getRandomValues(new Uint8Array(32));
  const cose = alg === -7 ? new Map([[1, 2], [3, -7], [-1, 1], [-2, pub.slice(1, 33)], [-3, pub.slice(33)]]) : new Map([[1, 1], [3, -8], [-1, 6], [-2, pub]]);
  const a = { id: b64u(id), count: 0, cose };
  const client = (type, challenge, o) => te.encode(JSON.stringify({ type, challenge, origin: ORIGIN, crossOrigin: false, ...o }));
  const auth = async (flags, count, o = {}) => cat(await sha(te.encode(o.rp || "defiscoring.com")), Uint8Array.of(flags, count >>> 24, count >>> 16 & 255, count >>> 8 & 255, count & 255));
  a.create = async (c, o = {}) => ({ id: a.id, client_data: b64u(client(o.type || "webauthn.create", o.challenge || c.challenge, o.client)),
    attestation: b64u(cbor(new Map([["fmt", "none"], ["attStmt", new Map()], ["authData", cat(await auth(o.flags ?? 0x45, 0, o), new Uint8Array(16), Uint8Array.of(0, id.length), id, cbor(o.cose || cose))]]))) });
  a.get = async (c, o = {}) => {
    const cd = client(o.type || "webauthn.get", o.challenge || c.challenge, o.client), ad = await auth(o.flags ?? 5, o.count ?? ++a.count, o);
    const msg = cat(ad, await sha(cd));
    let sig = alg === -7 ? der(new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, msg))) : new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, pair.privateKey, msg));
    if (o.tamper) { sig = sig.slice(); sig[sig.length - 1] ^= 1; }
    return { id: o.id || a.id, client_data: b64u(cd), authenticator_data: b64u(ad), signature: b64u(sig) };
  };
  return a;
}
const I = "/api/admin/identity";
const challenge = async (p, kind) => (await post(I + "/passkey/challenge", p, { kind })).body;
async function register(p, key, o) { const c = await challenge(p, "register"); return post(I + "/passkey/register", p, { challenge_id: c.challenge_id, response: await key.create(c, o) }); }
async function assertKey(p, key, o) { const c = await challenge(p, "assert"); return post(I + "/passkey/assert", p, { challenge_id: c.challenge_id, response: await key.get(c, o) }); }
const propose = (by, p, fingerprint, o = {}) => post(`${I}/${p.id}/propose`, by, { fingerprint, method_class: "passkey_in_person", record_ref: "test-record-0001", reason: "fixture verification", ...o });
const link = (p) => db().prepare("SELECT * FROM verified_identity WHERE principal_id = ?").bind(p.id).first();
async function activate(by, p) {
  const s = await stepUp(by, "roles.grant", { principal_id: p.id }, { identity_link: "activate", version: (await link(p))?.version });
  return { ...(await post(`${I}/${p.id}/activate`, by, { reason: "fixture activation", step_up_grant: s.grant })), statement: s.statement, grant: s.grant };
}
async function enrol(by, p, key, o) {
  const f = (await register(p, key)).body.fingerprint;
  await propose(by, p, f, o);
  return activate(by, p);
}
const NOTE = (p) => call(`/api/admin/users/${customer.id}`, { cookie: p.cookie, method: "PATCH", body: { note: "fixture" } });
const READ = (p) => call("/api/admin/users", { cookie: p.cookie });
let customer;
const audits = async (action) => (await db().prepare("SELECT * FROM admin_audit_log WHERE action = ? AND outcome = 'succeeded' ORDER BY chain_seq").bind(action).all()).results;

try {
  customer = await signIn(0xb0);
  const owner = await signIn(0xb1), second = await signIn(0xb2), support = await signIn(0xb3), analyst = await signIn(0xb4);
  await assign(owner, "owner"); await assign(second, "owner"); await assign(support, "support"); await assign(analyst, "analyst");

  // ---- off, warn and enforce with nobody linked -----------------------------------
  check("mode off: a privileged action works as before", (await NOTE(support)).status === 200);
  env.IDENTITY_LINK_MODE = "warn"; warnings.length = 0;
  check("mode warn: it still works, and the refusal it would be is logged once", (await NOTE(support)).status === 200 && warnings.filter((w) => /would refuse.*identity_link_required/.test(w)).length === 1, warnings);
  env.IDENTITY_LINK_MODE = "enforce";
  let r = await NOTE(support);
  check("enforce, no link: 403 identity_link_required", r.status === 403 && r.error === "identity_link_required", r);
  check("… reading is not affected", (await READ(support)).status === 200);
  check("… nor is a customer's own account", (await call("/api/auth/me", { cookie: customer.cookie })).status === 200);
  env.AUTHZ_MODE = "legacy"; await db().prepare("UPDATE users SET is_admin = 1 WHERE id = ?").bind(analyst.id).run();
  r = await NOTE(analyst);
  check("enforce covers the legacy admin flag too", r.status === 403 && r.error === "identity_link_required", r);
  await db().prepare("UPDATE users SET is_admin = 0 WHERE id = ?").bind(analyst.id).run(); env.AUTHZ_MODE = "roles";
  env.IDENTITY_LINK_MODE = "enforec";
  check("an unknown mode refuses", (await NOTE(support)).error === "identity_link_required");
  env.IDENTITY_LINK_MODE = "enforce";
  r = await NOTE(customer);
  check("a person without a role hears about the role, not about a link", r.status === 403 && !/identity/.test(r.error), r);
  const me = await call("/api/admin/roles/me", { cookie: owner.cookie });
  check("the owner's effective permissions are only the reads", me.body.permissions.length > 0 && me.body.permissions.every((a) => !PERMISSIONS[a].mutates), me.body);
  env.IDENTITY_LINK_MODE = "off";

  // Every action any role holds, against every refusing state.
  {
    const codes = ["identity_link_required", "identity_link_pending", "identity_link_expired", "identity_passkey_required", "identity_link_unavailable"];
    const wrong = []; let cells = 0;
    for (const role of Object.keys(MATRIX)) for (const action of Object.keys(PERMISSIONS)) {
      const p = (identity_link) => ({ id: "u_x", is_admin: 0, assignments: [{ id: "a", principal_id: "u_x", role_id: role, status: "active", expires_at: null, scope_json: null }], ...(identity_link ? { identity_link } : {}) });
      const ask = (l) => authorize(p(l), action, {}, { mode: "roles" });
      const base = ask(null);
      for (const code of codes) {
        const d = ask({ ok: false, code, reads: true, warn: false }), want = base.allow && !PERMISSIONS[action].mutates;
        cells++; if (d.allow !== want || (base.allow && !want && d.reason !== code)) wrong.push([role, action, code]);
      }
      for (const code of ["identity_link_suspended", "identity_link_revoked"]) { cells++; if (ask({ ok: false, code, reads: false, warn: false }).allow) wrong.push([role, action, code]); }
      cells++; if (ask({ ok: true }).allow !== base.allow) wrong.push([role, action, "an active link must allow exactly what the role allows"]);
    }
    check(`every role × every action × every link state (${cells} cells): the link only ever takes away`, wrong.length === 0 && cells > 500, wrong.slice(0, 5));
  }

  // ---- registration ------------------------------------------------------------------
  const kSup = await authenticator();
  check("a person without a role cannot store a passkey", (await post(I + "/passkey/challenge", customer, { kind: "register" })).error === "staff_role_required");
  check("signed out: 401 on every identity route", (await Promise.all([call(I), call(I + "/links"), post(I + "/passkey/challenge"), post(I + "/passkey/register"), post(I + "/passkey/assert"),
    ...["propose", "activate", "suspend", "revoke"].map((x) => post(`${I}/${support.id}/${x}`))])).every((x) => x.status === 401));
  delete env.PASSKEY_RP_ID;
  check("without the passkey host nothing starts: 503", (await post(I + "/passkey/challenge", support, { kind: "register" })).status === 503);
  env.PASSKEY_RP_ID = "defiscoring.com";
  for (const [name, o, want] of [
    ["another website", { client: { origin: "https://defiscoring.example" } }, "passkey_origin_mismatch"],
    ["a frame on another website", { client: { crossOrigin: true } }, "passkey_origin_mismatch"],
    ["another passkey host", { rp: "defiscoring.example" }, "passkey_origin_mismatch"],
    ["another challenge", { challenge: b64u(new Uint8Array(32)) }, "passkey_challenge_mismatch"],
    ["the wrong ceremony", { type: "webauthn.get" }, "passkey_wrong_type"],
    ["nobody present", { flags: 0x44 }, "passkey_user_absent"],
    ["the person not verified", { flags: 0x41 }, "passkey_user_unverified"],
    ["a key type that is not accepted", { cose: new Map([[1, 3], [3, -257], [-1, new Uint8Array(256)], [-2, new Uint8Array(3)]]) }, "passkey_key_unsupported"],
    ["a point that is not on the curve", { cose: new Map([[1, 2], [3, -7], [-1, 1], [-2, new Uint8Array(32).fill(1)], [-3, new Uint8Array(32).fill(1)]]) }, "passkey_key_invalid"],
  ]) { r = await register(support, kSup, o); check(`registration refuses ${name}`, r.error === want && r.status >= 400, [r.status, r.error]); }
  let c = await challenge(support, "register");
  const body = { challenge_id: c.challenge_id, response: await kSup.create(c) };
  check("another person cannot use the challenge", (await post(I + "/passkey/register", analyst, body)).status === 404);
  const support2 = await signIn(0xb3);
  check("nor can the same person from another session", (await post(I + "/passkey/register", support2, body)).status === 404);
  skew += 5 * 60 * 1000 + 1;
  check("an old challenge is refused", (await post(I + "/passkey/register", support, body)).error === "passkey_challenge_expired");
  c = await challenge(support, "register"); body.challenge_id = c.challenge_id; body.response = await kSup.create(c);
  r = await post(I + "/passkey/register", support, body);
  const fSup = r.body.fingerprint;
  check("a good passkey is stored, with the fingerprint to read out", r.status === 201 && /^[0-9a-f]{16}$/.test(fSup), r);
  check("its challenge works once", (await post(I + "/passkey/register", support, body)).error === "passkey_challenge_used");
  check("a passkey belongs to one person", (await register(analyst, kSup)).error === "passkey_already_registered");
  env.IDENTITY_LINK_MODE = "enforce";
  check("a passkey alone gives nothing", (await NOTE(support)).error === "identity_link_required");
  check("… and cannot be used to sign in to the console", (await post(I + "/passkey/challenge", support, { kind: "assert" })).error === "passkey_not_enrolled");
  env.IDENTITY_LINK_MODE = "off";
  for (const junk of [null, {}, { id: 1 }, { id: "x", client_data: "%%", attestation: "a" }, { id: "x", client_data: b64u(te.encode("[]")), attestation: b64u(Uint8Array.of(0xbf)) }]) {
    c = await challenge(support, "register");
    r = await post(I + "/passkey/register", support, { challenge_id: c.challenge_id, response: junk });
    check("malformed registration is a 4xx: " + JSON.stringify(junk)?.slice(0, 40), r.status >= 400 && r.status < 500, r);
  }

  // ---- proposal and activation -------------------------------------------------------
  delete env.IDENTITY_LINK_OPTION;
  check("no option set in this environment: no link can be proposed", (await propose(owner, support, fSup)).error === "identity_option_unrecorded");
  env.IDENTITY_LINK_OPTION = "passkey";
  for (const p of [support, analyst]) check(`${p === support ? "support" : "analyst"} cannot propose, activate, suspend or revoke`,
    (await Promise.all(["propose", "activate", "suspend", "revoke"].map((x) => post(`${I}/${owner.id}/${x}`, p, { reason: "x" })))).every((x) => x.status === 403));
  const kOwn = await authenticator(-8);
  const fOwn = (await register(owner, kOwn)).body.fingerprint;
  r = await propose(owner, owner, fOwn);
  check("nobody verifies themselves", r.status === 403 && !(await link(owner)), r);
  check("a fingerprint that does not match is refused", (await propose(owner, support, "0123456789abcdef")).error === "verification_failed" && !(await link(support)));
  check("another person's fingerprint is refused", (await propose(owner, support, fOwn)).error === "verification_failed");
  for (const ref of ["person@mail.example", addrFor(1), "passport-12345678", "short", null]) check("a private reference that looks personal is refused: " + String(ref).slice(0, 12), (await propose(owner, support, fSup, { record_ref: ref })).error === "record_ref_invalid");
  check("a method outside the option is refused", (await propose(owner, support, fSup, { method_class: "second_signer" })).error === "method_class_not_in_option");
  check("a reason is required", (await propose(owner, support, fSup, { reason: " " })).error === "reason_required");
  check("an unknown account: 404", (await propose(owner, { id: "nobody" }, fSup)).status === 404);
  r = await register(support2, await authenticator());
  check("another session cannot exchange the passkey that is waiting to be read out", r.status === 409 && r.error === "passkey_from_other_session", r);
  const seen = async (p) => (await call(I, { cookie: p.cookie })).body.passkeys;
  check("each session sees whether it registered the passkey itself, and not which one did", (await seen(support))[0].this_session === true && (await seen(support2))[0].this_session === false && !/session_id/.test(JSON.stringify(await seen(support2))));
  r = await propose(owner, support, fSup);
  check("a match makes a pending link; the answer leaves the private reference out", r.status === 201 && r.body.link.status === "pending" && !JSON.stringify(r.body).includes("test-record"), r);
  env.IDENTITY_LINK_MODE = "enforce"; check("pending: 403 identity_link_pending", (await NOTE(support)).error === "identity_link_pending"); env.IDENTITY_LINK_MODE = "off";
  r = await post(`${I}/${support.id}/activate`, owner, { reason: "x" });
  check("activation always asks for a step-up, even when step-up is not enforced", r.status === 403 && r.body.error === "step_up_required", r);
  const other = await stepUp(owner, "roles.grant", { principal_id: support.id }, { role_id: "auditor" });
  check("a step-up for another change does not work", (await post(`${I}/${support.id}/activate`, owner, { reason: "x", step_up_grant: other.grant })).error === "grant_payload_mismatch");
  const life = env.IDENTITY_LINK_LIFETIME_MS; delete env.IDENTITY_LINK_LIFETIME_MS;
  r = await activate(owner, support);
  check("no lifetime set: 503, and the link stays pending", r.status === 503 && r.error === "link_lifetime_unset" && (await link(support)).status === "pending", r);
  env.IDENTITY_LINK_LIFETIME_MS = life;
  r = await activate(second, support);
  check("an owner who did not verify the person cannot activate", r.status === 403 && r.error === "activator_not_verifier", r);
  r = await activate(owner, support);
  check("the verifier activates it", r.status === 200 && r.body.link.status === "active", r);
  check("what they signed names the account", new RegExp("Confirm that I verified the person behind account " + support.id).test(r.statement), r.statement);
  { const s = async (to) => (await post("/api/admin/step-up/challenge", owner, { action: "roles.revoke", resource: { principal_id: support.id }, payload: { identity_link: to, version: 2 }, summary: "Read a report" })).body.statement;
    check("… and so does ending a link, whatever the page calls it", new RegExp("Change: Revoke the verified identity of account " + support.id).test(await s("revoked")) && /Change: Suspend the verified identity/.test(await s("suspended"))); }
  check("the step-up works once", (await post(`${I}/${support.id}/activate`, owner, { reason: "again", step_up_grant: r.grant })).status === 403);

  // ---- the session must use the passkey ----------------------------------------------
  env.IDENTITY_LINK_MODE = "enforce";
  check("active link, passkey not used in this session: 403 identity_passkey_required", (await NOTE(support)).error === "identity_passkey_required");
  for (const [name, o, want] of [
    ["a changed signature", { tamper: true }, "passkey_signature_invalid"],
    ["another website", { client: { origin: "https://defiscoring.example" } }, "passkey_origin_mismatch"],
    ["another challenge", { challenge: b64u(new Uint8Array(32)) }, "passkey_challenge_mismatch"],
    ["the wrong ceremony", { type: "webauthn.create" }, "passkey_wrong_type"],
    ["the person not verified", { flags: 1 }, "passkey_user_unverified"],
    ["another key's id", { id: kOwn.id }, "passkey_not_enrolled"],
  ]) { r = await assertKey(support, kSup, o); check(`passkey sign-in refuses ${name}`, r.error === want && r.status === 403, [r.status, r.error]); }
  const thief = await authenticator(); thief.id = kSup.id;
  check("another key that claims this id is refused", (await assertKey(support, thief)).error === "passkey_signature_invalid");
  check("still refused after all of those", (await NOTE(support)).error === "identity_passkey_required");
  kSup.count = 10;
  check("the right passkey is accepted", (await assertKey(support, kSup)).status === 200);
  check("… and the privileged action works", (await NOTE(support)).status === 200);
  check("… in that session only", (await NOTE(support2)).error === "identity_passkey_required");
  r = await assertKey(support2, kSup, { count: 11 });
  check("a counter that does not grow is refused (a copied authenticator)", r.error === "passkey_counter_not_increasing", r);
  check("a role still decides: support cannot grant one", (await post("/api/admin/roles/assignments", support, { principal_id: customer.id, role_id: "auditor", reason: "x" })).status === 403);
  r = await call(I, { cookie: support.cookie });
  check("a person sees their own state, without the reference or the key", r.body.state === "active" && r.body.passkeys[0].fingerprint === fSup && !/test-record|public_key/.test(JSON.stringify(r.body)), r.body);
  r = await call(I + "/links", { cookie: owner.cookie });
  check("an owner lists the links, without the reference", r.status === 200 && r.body.links.length === 1 && !/test-record|record_ref/.test(JSON.stringify(r.body)), r.body);
  check("support cannot list them", (await call(I + "/links", { cookie: support.cookie })).status === 403);
  await call("/api/auth/logout", { cookie: support.cookie, method: "POST" });
  check("signing out ends the passkey session with the session", (await db().prepare("SELECT COUNT(*) n FROM passkey_sessions WHERE session_id = ?").bind(support.session).first()).n === 0);
  Object.assign(support, await signIn(0xb3));
  check("a new session starts without it", (await NOTE(support)).error === "identity_passkey_required");
  await assertKey(support, kSup);

  // ---- both owners linked, as they would be before enforcing -------------------------
  env.IDENTITY_LINK_MODE = "off";
  const kSec = await authenticator();
  await propose(second, owner, fOwn);
  check("two owners verify each other (Ed25519 and P-256)", (await activate(second, owner)).status === 200 && (await enrol(owner, second, kSec)).status === 200);
  env.IDENTITY_LINK_MODE = "enforce";
  check("each owner signs in with their passkey", (await assertKey(owner, kOwn)).status === 200 && (await assertKey(second, kSec)).status === 200);

  // ---- suspension, lifting, revocation -------------------------------------------------
  check("nobody ends their own link", (await post(`${I}/${owner.id}/revoke`, owner, { reason: "x" })).status === 403);
  const before = (await link(support)).expires_at;
  r = await post(`${I}/${support.id}/suspend`, owner, { reason: "fixture suspension" });
  check("suspend works", r.status === 200 && r.body.link.status === "suspended", r);
  check("suspended: privileged actions and reads are both refused", (await NOTE(support)).error === "identity_link_suspended" && (await READ(support)).error === "identity_link_suspended");
  check("suspended: the passkey cannot open a session", (await assertKey(support, kSup)).error === "identity_link_suspended");
  skew += 3600000;
  r = await activate(owner, support);
  check("lifting a suspension keeps the end date: it verifies nobody", r.status === 200 && r.body.link.expires_at === before, [r.body, before]);
  check("… and the passkey must be used again", (await NOTE(support)).error === "identity_passkey_required" && (await assertKey(support, kSup)).status === 200 && (await NOTE(support)).status === 200);

  // ---- a lost device: verified again ----------------------------------------------------
  const kNew = await authenticator();
  const fNew = (await register(support, kNew)).body.fingerprint;
  check("registering another passkey does not replace the active one", (await NOTE(support)).status === 200);
  await propose(owner, support, fNew, { record_ref: "test-record-0002" });
  check("while it is verified again the link is pending and refuses", (await NOTE(support)).error === "identity_link_pending");
  await activate(owner, support);
  check("the old passkey no longer works", (await assertKey(support, kSup)).error === "passkey_not_enrolled");
  r = (await db().prepare("SELECT credential_id, status FROM principal_passkeys WHERE principal_id = ?").bind(support.id).all()).results;
  check("… and is stored as revoked, so nobody can bind it again", r.find((x) => x.credential_id === kSup.id).status === "revoked" && r.find((x) => x.credential_id === kNew.id).status === "active", r);
  check("the new one does", (await assertKey(support, kNew)).status === 200 && (await NOTE(support)).status === 200);

  // ---- expiry -----------------------------------------------------------------------------
  const wasActive = (await db().prepare("SELECT * FROM verified_identity").all()).results;
  const oldKeys = (await db().prepare("SELECT * FROM principal_passkeys").all()).results;
  const end = await link(support);
  skew += end.expires_at - Date.now() - 2000;
  Object.assign(support, await signIn(0xb3)); await assertKey(support, kNew);
  check("just before the end it works", (await NOTE(support)).status === 200);
  skew += 2000;
  check("at the end: 403 identity_link_expired", (await NOTE(support)).error === "identity_link_expired");
  check("… reads still work", (await READ(support)).status === 200);
  check("… the expiry is stored and audited once, by the system", (await link(support)).status === "expired" && (await audits("identity.link_expire")).filter((x) => x.target_id === support.id && x.actor_id === "system:expiry").length === 1);

  // ---- revocation, and a restore that would undo it ------------------------------------------
  env.IDENTITY_LINK_MODE = "off";
  Object.assign(owner, await signIn(0xb1));
  r = await post(`${I}/${support.id}/revoke`, owner, { reason: "fixture revocation" });
  check("revoke works on an expired link", r.status === 200 && r.body.link.status === "revoked", r);
  check("every passkey of the person is revoked", (await db().prepare("SELECT COUNT(*) n FROM principal_passkeys WHERE principal_id = ? AND status <> 'revoked'").bind(support.id).first()).n === 0);
  const fAgain = (await register(support, await authenticator())).body.fingerprint;
  check("revoked is final", (await propose(owner, support, fAgain)).error === "invalid_transition");
  let threw = ""; try { await db().prepare("UPDATE verified_identity SET status = 'active' WHERE principal_id = ?").bind(support.id).run(); } catch (e) { threw = e.message; }
  check("the database refuses it too", /identity_link_closed/.test(threw), threw);
  threw = ""; try { await db().prepare("INSERT INTO verified_identity (principal_id, record_ref, option, method_class, verifier_id, status, verified_at, expires_at, version, updated_at) VALUES (?, 'test-record-9', 'passkey', 'passkey_remote', ?, 'active', 1, 2, 1, 1)").bind(analyst.id, owner.id).run(); } catch (e) { threw = e.message; }
  check("the database refuses a link that starts active", /identity_link_closed/.test(threw), threw);

  // Put the tables back as they were while support was active; the audit log is newer.
  const raw = db().db;
  const putBack = (rows, keys) => {
    raw.exec("DELETE FROM passkey_sessions; DELETE FROM verified_identity; DELETE FROM principal_passkeys; DROP TRIGGER trg_verified_identity_insert;");
    for (const [t, list] of [["principal_passkeys", keys], ["verified_identity", rows]]) for (const x of list) raw.prepare(`INSERT INTO ${t} (${Object.keys(x).map((k) => `"${k}"`).join(",")}) VALUES (${Object.keys(x).map(() => "?").join(",")})`).run(...Object.values(x));
    raw.exec("CREATE TRIGGER trg_verified_identity_insert BEFORE INSERT ON verified_identity WHEN NEW.status <> 'pending' BEGIN SELECT RAISE(ABORT, 'identity_link_closed'); END;");
  };
  putBack(wasActive, oldKeys);
  check("restore fixture: support is active again", (await link(support)).status === "active");
  let g = await runRestoreGuards(env, { now: Date.now() });
  check("after a restore the revocation is applied again, and nothing else changes", g.ok && g.identity.lowered.length === 1 && g.identity.lowered[0].to === "revoked" && (await link(support)).status === "revoked"
    && (await link(owner)).status === "active", g.identity ?? g);
  check("… the person's passkeys with it", (await db().prepare("SELECT COUNT(*) n FROM principal_passkeys WHERE principal_id = ? AND status <> 'revoked'").bind(support.id).first()).n === 0);
  g = await runRestoreGuards(env, { now: Date.now() });
  check("running it again changes nothing", g.identity.lowered.length === 0, g.identity);
  // A restore to before a second verification must not bring the replaced passkey back.
  const o1 = (await db().prepare("SELECT * FROM verified_identity").all()).results, k1 = (await db().prepare("SELECT * FROM principal_passkeys").all()).results;
  await enrol(second, owner, await authenticator());
  putBack(o1, k1);
  g = await runRestoreGuards(env, { now: Date.now() });
  check("a restore to before a second verification leaves the link expired, not active with the old passkey", (await link(owner)).status === "expired", g.identity);

  // ---- account deletion ---------------------------------------------------------------------
  await db().prepare("DELETE FROM role_assignments WHERE principal_id = ?").bind(support.id).run();
  Object.assign(support, await signIn(0xb3));
  r = await post("/api/account/delete", support);
  check("an account with a link cannot be half deleted: 409, nothing erased", r.status === 409 && r.body.error === "role_records_retained" && !!(await link(support)), r);

  // ---- a change signed for one version, and two owners ending each other -----------------------
  {
    const keep = env, S2 = 0xc1;
    env = newEnv();
    const a = await signIn(S2), b = await signIn(S2 + 1), c = await signIn(S2 + 2);
    await assign(a, "owner"); await assign(b, "owner"); await assign(c, "support");
    const f1 = (await register(c, await authenticator())).body.fingerprint;
    await propose(a, c, f1);
    // Between the check of the signature and the change, the link moves to another passkey.
    const real = db().prepare.bind(db()); let reads = 0;
    db().prepare = (q) => { if (/^SELECT \* FROM verified_identity WHERE principal_id/.test(q) && ++reads === 2) db().db.exec("UPDATE verified_identity SET version = version + 1"); return real(q); };
    const s = await stepUp(a, "roles.grant", { principal_id: c.id }, { identity_link: "activate", version: 1 });
    const moved = await post(`${I}/${c.id}/activate`, a, { reason: "x", step_up_grant: s.grant });
    db().prepare = real;
    check("a link that changed after the step-up check is not activated", reads >= 2 && moved.status === 409 && moved.error === "version_conflict" && (await link(c)).status === "pending", [reads, moved]);
    for (const [p, v] of [[a, b], [b, a]]) {
      await db().prepare("INSERT INTO verified_identity (principal_id, record_ref, option, method_class, verifier_id, status, version, updated_at) VALUES (?, 'test-record-7', 'passkey', 'passkey_in_person', ?, 'pending', 1, 1)").bind(p.id, v.id).run();
      await db().prepare("UPDATE verified_identity SET status = 'active', verified_at = 1, expires_at = ? WHERE principal_id = ?").bind(Date.now() + 864e5, p.id).run();
    }
    const batch = db().batch.bind(db()); let held = [];
    db().batch = (st) => new Promise((ok, no) => { held.push(() => batch(st).then(ok, no)); if (held.length === 2) { const go = held; held = null; db().batch = batch; go.reduce((q, f) => q.then(f), Promise.resolve()); } });
    const both = await Promise.all([post(`${I}/${b.id}/revoke`, a, { reason: "x" }), post(`${I}/${a.id}/revoke`, b, { reason: "x" })]);
    db().batch = batch;
    check("two owners who revoke each other at the same moment: one succeeds, and one link stays active", held === null && both.map((x) => x.status).sort().join() === "200,409" &&
      [await link(a), await link(b)].filter((x) => x.status === "active").length === 1, both);
    env = keep;
  }

  // ---- records ---------------------------------------------------------------------------------
  const rows = (await db().prepare("SELECT * FROM admin_audit_log WHERE chain_seq IS NOT NULL ORDER BY chain_seq").all()).results;
  check("the audit chain verifies", verifyAuditChain(rows).ok);
  check("proposal, activation, expiry, suspension and revocation each left a row", (await Promise.all(["propose", "activate", "expire", "suspend", "revoke"].map((x) => audits("identity.link_" + x)))).every((x) => x.length > 0));
  check("every activation names its step-up", (await audits("identity.link_activate")).every((x) => JSON.parse(x.step_up_json || "null")?.grant_id));
  const text = JSON.stringify(rows.filter((x) => x.action.startsWith("identity.")));
  check("no audit row holds a private reference, a key or a challenge", !/test-record|public_key|challenge/.test(text), text.slice(0, 300));
  const cols = ["verified_identity", "principal_passkeys", "passkey_challenges", "passkey_sessions"].flatMap((t) => raw.prepare(`PRAGMA table_info(${t})`).all().map((x) => x.name));
  check("no column is for a name, an address, a contact detail or a document", cols.length > 20 && !cols.some((x) => /name|mail|phone|address|document|birth|wallet/.test(x)), cols);
  // A failed audit write must leave no link behind.
  const n0 = (await db().prepare("SELECT COUNT(*) n FROM verified_identity").first()).n;
  const fAn = (await register(analyst, await authenticator())).body.fingerprint;
  raw.exec("CREATE TRIGGER t_fail BEFORE INSERT ON admin_audit_log BEGIN SELECT RAISE(ABORT, 'fixture'); END;");
  r = await propose(second, analyst, fAn);
  check("no audit row, no link: 503", r.status === 503 && (await db().prepare("SELECT COUNT(*) n FROM verified_identity").first()).n === n0, r);
  raw.exec("DROP TRIGGER t_fail;");
  // Two proposals from the same state: one wins.
  const two = await Promise.all([propose(second, analyst, fAn), propose(second, analyst, fAn)]);
  check("two proposals at once: one is stored, and nothing is half written", two.filter((x) => x.status === 201).length >= 1 && (await db().prepare("SELECT COUNT(*) n FROM principal_passkeys WHERE principal_id = ? AND status = 'proposed'").bind(analyst.id).first()).n === 1, two);

  // ---- off, and a missing table -----------------------------------------------------------------
  env.IDENTITY_LINK_MODE = "enforce";
  raw.exec("DROP TABLE passkey_sessions; DROP TABLE verified_identity;");
  r = await NOTE(analyst);
  check("enforce, and the link cannot be read: refused, not allowed", r.status === 403, r);
  await assign(second, "support");
  r = await NOTE(second);
  check("… with its own code", r.error === "identity_link_unavailable", r);
  check("… the routes answer 503", (await call(I, { cookie: second.cookie })).status === 503);
  env.ADMIN_ROLES_API_ENABLED = undefined;
  check("switch off: the routes do not exist", (await call(I, { cookie: second.cookie })).status === 404);

  // ---- the parser, on its own ----------------------------------------------------------------------
  const refuses = (b) => { try { decodeCbor(Uint8Array.from(b)); return false; } catch (e) { return e.code === "malformed_passkey_response"; } };
  check("the parser refuses cut-off, endless, too deep, too long and repeated input", refuses([]) && refuses([0x58]) && refuses([0x58, 9, 1]) && refuses([0xbf]) && refuses([0x5f]) && refuses(Array(20).fill(0x81))
    && refuses([0xb8, 200]) && refuses([0x9a, 255, 255, 255, 255]) && refuses([0xa2, 1, 1, 1, 2]) && refuses([0xfb, 0, 0, 0, 0, 0, 0, 0, 0]));
  let odd = 0; for (let i = 0; i < 3000; i++) { try { decodeCbor(crypto.getRandomValues(new Uint8Array(1 + i % 64))); } catch (e) { if (e.code !== "malformed_passkey_response") odd++; } }
  check("3,000 random inputs: a value or a typed refusal, nothing else", odd === 0, odd);
  check("the passkey host has no default, and origins must be https on that host", relyingParty({ ALLOWED_ORIGINS: ORIGIN }) === null
    && relyingParty({ PASSKEY_RP_ID: "defiscoring.com", ALLOWED_ORIGINS: "http://defiscoring.com,https://defiscoring.com.evil.example,https://notdefiscoring.com" }) === null
    && relyingParty({ PASSKEY_RP_ID: "defiscoring.com", ALLOWED_ORIGINS: "https://www.defiscoring.com,http://localhost:4000" }).origins.join() === "https://www.defiscoring.com");
  check("no network request was attempted", fetched === 0, fetched);
} catch (e) { check("the suite ran to the end", false, String(e.stack)); }
const failed = results.filter((x) => !x).length;
console.log(`\nidentity-link: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
