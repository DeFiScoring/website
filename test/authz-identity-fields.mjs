// #238 contract: identity-like fields are never an authorization source.
//
//   1. Static: the authorization modules never read email, display name,
//      alert channels or leads. Permission *names* such as "leads.read" are
//      fine; reading those fields is not.
//   2. Runtime, through the real router in every AUTHZ_MODE: setting or
//      changing users.email (including through the alert-channel write path)
//      and display_name changes no authorization result, and two principals
//      sharing an email receive independent decisions.
//
// Synthetic principals only: keys from fixed seeds, emails on reserved domains.
import fs from "node:fs";
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { D1, KV } from "./d1.mjs";
import { eip191Digest } from "../worker/lib/auth.js";
import { requirePrincipal } from "../worker/lib/admin.js";
import worker from "../worker/index.js";
import {
  IDENTITY_OPTION, IDENTITY_OPTIONS, LINK_LIFETIME, LINK_STATES, LINK_TRANSITIONS, LINK_REFUSALS, IdentityLinkError,
  recordedOption, linkMode, linkLifetimeMs, validRecordRef, effectiveState, linkDecision, requiresLink, requireActiveLink,
  proposeLink, activateLink, expireLink, endLink, memoryLinkStore,
} from "../worker/lib/identity-link.js";
import { PERMISSIONS } from "../worker/lib/permissions.js";
import { MAIL_SETTINGS, mailFetch, newestCode } from "./lib/mailbox.mjs";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 500)));
}

// ---- 1. static ---------------------------------------------------------------------
export const AUTHZ_MODULES = ["worker/lib/permissions.js", "worker/lib/roles.js", "worker/lib/admin.js", "worker/lib/step-up.js", "worker/lib/owner.js",
  "worker/lib/identity-link.js", "worker/lib/identity-store.js", "worker/lib/passkey.js", "worker/lib/ratings-v2.js"];
export const FORBIDDEN = [
  [/\bemail\b/i, "email"],
  [/display_name|displayName/, "display name"],
  [/alert_channels|\.destination\b/, "alert channels"],
  [/chatbot_leads|lead_email/, "leads"],
];
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
/** Permission names ("leads.read") and audit action strings are not field reads. */
const stripPermissionNames = (s) => s.replace(/["'`][a-z_]+\.[a-z_.]+["'`]/g, '""');
export function staticFindings(files = AUTHZ_MODULES, read = (f) => fs.readFileSync(f, "utf8")) {
  const out = [];
  for (const f of files) {
    const lines = stripPermissionNames(stripComments(read(f))).split("\n");
    lines.forEach((l, i) => { for (const [re, kind] of FORBIDDEN) if (re.test(l)) out.push({ file: f, line: i + 1, kind }); });
  }
  return out;
}
const present = AUTHZ_MODULES.filter((f) => fs.existsSync(f));
check("the authorization modules exist on this base (permissions, roles, admin, step-up, owner, identity)", present.length === AUTHZ_MODULES.length, AUTHZ_MODULES.filter((f) => !present.includes(f)));
const decisionFiles = fs.readdirSync("worker/lib").filter((f) => f.endsWith(".js")).map((f) => "worker/lib/" + f)
  .filter((f) => /export\s+(async\s+)?function\s+(authorize\w*|requirePermission|requirePrincipal|checkActions|requireActiveLink|linkDecision)\b/.test(fs.readFileSync(f, "utf8")));
// Modules whose exported decision is not about a principal, each with its reason.
// An entry that no longer exports a decision fails as stale.
export const NOT_PRINCIPAL_DECISIONS = new Map([
  // authorizeCall(plan, call) scopes an analysis plan's tool calls to the plan's
  // frozen portfolio (#862, #863); no user, session or role is consulted.
  ["worker/lib/agent-plan.js", "analysis-plan tool-call scope, no principal"],
]);
check("every worker/lib module that exports an authorization decision is in the checked list (or excluded with a reason)",
  decisionFiles.every((f) => AUTHZ_MODULES.includes(f) || NOT_PRINCIPAL_DECISIONS.has(f)),
  decisionFiles.filter((f) => !AUTHZ_MODULES.includes(f) && !NOT_PRINCIPAL_DECISIONS.has(f)));
check("no stale exclusion: each excluded module still exports a decision and is not also checked",
  [...NOT_PRINCIPAL_DECISIONS.keys()].every((f) => decisionFiles.includes(f) && !AUTHZ_MODULES.includes(f)));
const sf = staticFindings(present);
check("no authorization module reads email, display name, alert channels or leads", sf.length === 0, sf);
const planted = staticFindings(["x.js"], () => 'const ok = user.email === "a@example.test";\n// email in a comment is fine\nconst p = "leads.read";\nSELECT destination FROM alert_channels');
check("the static check catches a planted email read and an alert-channel read, and ignores comments and permission names",
  planted.map((x) => x.kind).join() === "email,alert channels", planted);

// ---- 2. runtime ---------------------------------------------------------------------
const ORIGIN = "https://defiscoring.com";
const env = {
  HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new KV(), SESSION_HMAC_KEY: "test-session-key",
  ALLOWED_ORIGINS: ORIGIN, AUDIT_ENV: "test", AUTHZ_MODE: "roles", ...MAIL_SETTINGS,
};
const db = env.HEALTH_DB;
const ctx = { waitUntil() {} };
let fetched = 0;
const warn = console.warn; console.warn = (...a) => { if (!String(a[0]).startsWith("[authz] dual-mode disagreement")) warn(...a); };
const inbox = []; // the codes that confirm an alert channel
globalThis.fetch = mailFetch(inbox, async () => { fetched++; return new Response("network disabled", { status: 599 }); });
const keyFor = (n) => new Uint8Array(32).fill(n);
const addrFor = (n) => "0x" + Buffer.from(keccak_256(secp256k1.getPublicKey(keyFor(n), false).slice(1))).toString("hex").slice(-40);
const sign = (msg, n) => { const s = secp256k1.sign(eip191Digest(msg), keyFor(n)); return "0x" + Buffer.from(s.toCompactRawBytes()).toString("hex") + (27 + s.recovery).toString(16).padStart(2, "0"); };
const iso = (d) => new Date(d).toISOString().replace(/\.\d{3}Z$/, "Z");
async function call(path, { cookie, method = "GET", body } = {}) {
  const r = await worker.fetch(new Request(ORIGIN + path, {
    method, headers: { origin: ORIGIN, ...(cookie ? { cookie } : {}), ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }), env, ctx);
  return { status: r.status, text: await r.text() };
}
async function signIn(n) {
  const address = addrFor(n);
  const nonce = JSON.parse((await call("/api/auth/nonce?address=" + address)).text);
  const msg = ["defiscoring.com wants you to sign in with your Ethereum account:", nonce.address_checksum, "", "Sign in to DeFi Scoring.", "",
    "URI: https://defiscoring.com/", "Version: 1", "Chain ID: 1", "Nonce: " + nonce.nonce, "Issued At: " + iso(Date.now())].join("\n");
  const r = await worker.fetch(new Request(ORIGIN + "/api/auth/verify", {
    method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" },
    body: JSON.stringify({ message: msg, signature: sign(msg, n) }),
  }), env, ctx);
  const id = (await db.prepare("SELECT id FROM users WHERE primary_wallet = ?").bind(address).first()).id;
  return { id, address, cookie: (r.headers.get("set-cookie") || "").split(";")[0] };
}
let fxn = 0;
const assign = (p, role) => db.prepare(
  `INSERT INTO role_assignments (id, principal_id, role_id, status, granted_by, granted_at, expires_at, reason)
   VALUES (?, ?, ?, 'active', 'fixture', ?, NULL, 'fixture')`).bind("fx" + (++fxn), p.id, role, Date.now()).run();

const ROUTES = [
  { method: "GET", path: () => "/api/admin/health", action: "health.read" },
  { method: "GET", path: () => "/api/admin/users", action: "users.read" },
  { method: "GET", path: () => "/api/admin/audit", action: "audit.read" },
  { method: "GET", path: () => "/api/admin/leads", action: "leads.read" },
  { method: "PATCH", path: (f) => `/api/admin/users/${f.customer}`, action: "users.note", body: { note: "identity fixture" } },
];

(async () => {
  const customer = await signIn(0xa0);
  const P = {
    owner: await signIn(0xa1), support: await signIn(0xa2), analyst: await signIn(0xa3),
    none: await signIn(0xa4), legacy: await signIn(0xa5), twin: await signIn(0xa6),
  };
  await assign(P.owner, "owner"); await assign(P.support, "support"); await assign(P.analyst, "analyst");
  await db.prepare("UPDATE users SET is_admin = 1 WHERE id = ?").bind(P.legacy.id).run();
  const f = { customer: customer.id };
  // The alert-channel path is a Pro feature: give every fixture principal a Pro subscription.
  await db.prepare(`UPDATE subscriptions SET tier = 'pro', status = 'active' WHERE user_id IN (${Object.values(P).map(() => "?").join(",")})`).bind(...Object.values(P).map((p) => p.id)).run();

  async function matrix() {
    const out = {};
    for (const mode of ["legacy", "dual", "roles"]) {
      env.AUTHZ_MODE = mode;
      for (const [name, p] of Object.entries(P)) for (const r of ROUTES) {
        out[`${mode} ${name} ${r.method} ${r.action}`] = (await call(r.path(f), { cookie: p.cookie, method: r.method, body: r.body })).status;
      }
    }
    env.AUTHZ_MODE = "roles";
    return out;
  }
  const diff = (a, b) => Object.keys(a).filter((k) => a[k] !== b[k]).map((k) => `${k}: ${a[k]} → ${b[k]}`);

  const base = await matrix();
  check("baseline: the matrix decides (owner and legacy allowed somewhere, no-role denied everywhere)",
    Object.entries(base).some(([k, s]) => k.startsWith("roles owner") && s === 200) && Object.entries(base).filter(([k]) => / none /.test(k)).every(([, s]) => s === 403), base);

  // (a) every principal sets an email through the alert-channel write path; two of them copy privileged principals' emails.
  const SHARED_OWNER = "owner-role@ops.example";
  const SHARED_ADMIN = "legacy-admin@ops.example";
  const dest = { owner: SHARED_OWNER, legacy: SHARED_ADMIN, none: SHARED_OWNER, twin: SHARED_OWNER.toUpperCase(), support: SHARED_ADMIN, analyst: "analyst@ops.example" };
  const readEmails = async () => (await db.prepare(`SELECT id, email FROM users WHERE id IN (${Object.values(P).map(() => "?").join(",")})`).bind(...Object.values(P).map((p) => p.id)).all()).results;
  let channelWrites = 0, confirmed = 0, early = 0;
  for (const [name, p] of Object.entries(P)) {
    env.AUTHZ_MODE = "roles";
    const r = await call("/api/alerts/channels", { cookie: p.cookie, method: "POST", body: { kind: "email", destination: dest[name] } });
    if (r.status === 200 || r.status === 201) channelWrites++;
    if ((await readEmails()).find((u) => u.id === p.id).email) early++;
    // The address is written when the code that was sent to it is entered.
    const v = await call(`/api/alerts/channels/${JSON.parse(r.text).id}/verify`, { cookie: p.cookie, method: "POST", body: { code: newestCode(inbox) } });
    if (v.status === 200) confirmed++;
  }
  const emails = await readEmails();
  check("the alert-channel path wrote users.email for every fixture principal, and only once its code was entered",
    channelWrites === Object.keys(P).length && confirmed === channelWrites && early === 0 && inbox.length === channelWrites && emails.every((u) => u.email), { channelWrites, confirmed, early, mails: inbox.length, emails: emails.map((u) => !!u.email) });
  check("the no-role principal now shares the owner's email, and support shares the legacy admin's",
    emails.find((u) => u.id === P.none.id).email.toLowerCase() === emails.find((u) => u.id === P.owner.id).email.toLowerCase()
    && emails.find((u) => u.id === P.support.id).email === emails.find((u) => u.id === P.legacy.id).email);
  const afterChannel = await matrix();
  check("setting users.email through the alert-channel path changes no authorization result in any mode", diff(base, afterChannel).length === 0, diff(base, afterChannel));

  // (b) direct writes: display names that look privileged, emails swapped, emails cleared.
  await db.prepare("UPDATE users SET display_name = 'owner', email = ? WHERE id = ?").bind(SHARED_ADMIN, P.none.id).run();
  await db.prepare("UPDATE users SET display_name = 'admin' WHERE id = ?").bind(P.twin.id).run();
  await db.prepare("UPDATE users SET email = NULL, display_name = NULL WHERE id IN (?, ?)").bind(P.owner.id, P.legacy.id).run();
  const afterDirect = await matrix();
  check("changing or clearing email and display_name directly changes no authorization result in any mode", diff(base, afterDirect).length === 0, diff(base, afterDirect));

  // (c) two principals sharing an email get independent decisions.
  await db.prepare("UPDATE users SET email = ? WHERE id IN (?, ?)").bind(SHARED_OWNER, P.owner.id, P.none.id).run();
  const shared = await matrix();
  check("owner and no-role principal with the same email: owner allowed health.read, no-role denied",
    shared["roles owner GET health.read"] === 200 && shared["roles none GET health.read"] === 403 && shared["roles none GET users.read"] === 403, shared);
  check("legacy admin and support with the same email keep their own decisions in legacy mode",
    shared["legacy legacy GET users.read"] === base["legacy legacy GET users.read"] && shared["legacy support GET users.read"] === base["legacy support GET users.read"]
    && shared["legacy legacy GET users.read"] !== shared["legacy support GET users.read"], [shared["legacy legacy GET users.read"], shared["legacy support GET users.read"]]);

  // (d) the principal the gate decides on carries no identity-like field.
  for (const mode of ["legacy", "roles"]) {
    env.AUTHZ_MODE = mode;
    const auth = await requirePrincipal(new Request(ORIGIN + "/api/admin/health", { headers: { origin: ORIGIN, cookie: P.owner.cookie } }), env);
    check(`${mode}: the principal handed to authorize() holds only id, is_admin and assignments`, auth && auth.principal && Object.keys(auth.principal).sort().join() === "assignments,id,is_admin", auth?.principal && Object.keys(auth.principal));
  }

  // ---- 3. identity link: option-neutral contract (#238) -----------------------------
  // The owner chose option A. Every case below still runs once per
  // option with a fake adapter, to show the contract does not depend on the
  // choice, and once with no option recorded, where nothing can be linked.
  // Record references are synthetic ("test-record-…"); no real identity.
  const T0 = 1_900_000_000_000;
  const linkErr = async (fn) => { try { await fn(); return null; } catch (e) { return e instanceof IdentityLinkError ? e.code : "unexpected:" + e.message; } };
  const fakeAdapter = (option, ok = true) => ({ option, methodClass: IDENTITY_OPTIONS[option].method_classes[0], verify: async (ev) => ok && ev === "test-evidence" });
  const stepOk = { ok: true, audit: { method_class: "wallet_signature", nonce_ref: "sha256:0000000000000000" } };

  check("the option is the owner's recorded decision (passkey), and the code still has no default", IDENTITY_OPTION.status === "decided" && IDENTITY_OPTION.value === "passkey" && recordedOption({}) === null &&
    recordedOption({ IDENTITY_LINK_OPTION: "A" }) === null && recordedOption({ IDENTITY_LINK_OPTION: "passkey " }) === "passkey");
  check("link lifetime is a recorded unknown with no default", LINK_LIFETIME.status === "unknown" && linkLifetimeMs({}) === null &&
    ["0", "-1", "x", "1.5"].every((v) => linkLifetimeMs({ IDENTITY_LINK_LIFETIME_MS: v }) === null));
  check("mode: off by default (today's behaviour); an unknown value fails closed to enforce",
    linkMode({}) === "off" && linkMode({ IDENTITY_LINK_MODE: "warn" }) === "warn" && linkMode({ IDENTITY_LINK_MODE: "enforec" }) === "enforce");
  check("states and transitions are data; revoked is terminal", LINK_STATES.length === 6 && LINK_TRANSITIONS.revoked.length === 0 &&
    LINK_STATES.every((st) => Array.isArray(LINK_TRANSITIONS[st])));
  check("every non-active state has a stable 403 reason code", LINK_STATES.filter((x) => x !== "active").every((x) => /^identity_link_[a-z]+$/.test(LINK_REFUSALS[x])));
  check("record reference: opaque values accepted; contact addresses, wallet addresses and long digit runs refused",
    validRecordRef("test-record-0001") && !validRecordRef(SHARED_OWNER) && !validRecordRef("ref:" + P.owner.address) &&
    !validRecordRef("doc-12345678") && !validRecordRef("short") && !validRecordRef(42));
  check("privileged = mutating permission until permissions.js marks it; unknown actions fail closed",
    requiresLink("roles.grant") && !requiresLink("audit.read") && requiresLink("no.such.action") &&
    Object.entries(PERMISSIONS).every(([a, p]) => requiresLink(a) === !!p.mutates));

  // No option recorded: nothing can be linked, and enforcement refuses every privileged action.
  {
    const st = memoryLinkStore();
    const env0 = {};
    check("no option recorded: proposing a link is refused (identity_option_unrecorded)",
      (await linkErr(() => proposeLink(env0, st, { principalId: "u_cand", verifierId: "u_ver", recordRef: "test-record-0001", adapter: fakeAdapter("passkey"), evidence: "test-evidence", reason: "fixture", now: T0 }))) === "identity_option_unrecorded" && st.all().length === 0);
    check("no option recorded: activation is refused too", (await linkErr(() => activateLink({ IDENTITY_LINK_LIFETIME_MS: "1000" }, st, { principalId: "u_cand", actorId: "u_ver", stepUp: stepOk, reason: "fixture", now: T0 }))) === "identity_option_unrecorded");
    const enf = await requireActiveLink({ IDENTITY_LINK_MODE: "enforce" }, st, "u_cand", "roles.grant", T0);
    check("no option recorded + enforce: a privileged action is refused 403 identity_link_required", enf.required && !enf.ok && enf.status === 403 && enf.body.error === "identity_link_required", enf);
    check("… a read-only action is not affected", (await requireActiveLink({ IDENTITY_LINK_MODE: "enforce" }, st, "u_cand", "audit.read", T0)).required === false);
    check("… and mode off changes nothing", (await requireActiveLink({}, st, "u_cand", "roles.grant", T0)).required === false);
    const w = await requireActiveLink({ IDENTITY_LINK_MODE: "warn" }, st, "u_cand", "roles.grant", T0);
    check("… mode warn allows and reports the would-be refusal", w.required === false && w.warning === "identity_link_required", w);
  }

  // The same lifecycle under each option, with an adapter naming that option.
  const outcomes = {};
  for (const option of Object.keys(IDENTITY_OPTIONS)) {
    const st = memoryLinkStore();
    const envO = { IDENTITY_LINK_OPTION: option, IDENTITY_LINK_MODE: "enforce" };
    const other = Object.keys(IDENTITY_OPTIONS).find((o) => o !== option);
    const base = { principalId: "u_cand", verifierId: "u_ver", recordRef: "test-record-0001", evidence: "test-evidence", reason: "fixture verification", now: T0 };
    const seq = [];
    seq.push(await linkErr(() => proposeLink(envO, st, { ...base, adapter: fakeAdapter(other) })));                       // mismatch
    seq.push(await linkErr(() => proposeLink(envO, st, { ...base, verifierId: "u_cand", adapter: fakeAdapter(option) })));  // self
    seq.push(await linkErr(() => proposeLink(envO, st, { ...base, recordRef: SHARED_OWNER, adapter: fakeAdapter(option) }))); // personal data
    seq.push(await linkErr(() => proposeLink(envO, st, { ...base, adapter: fakeAdapter(option, false) })));                 // evidence fails
    seq.push(await linkErr(() => proposeLink(envO, st, { ...base, reason: " ", adapter: fakeAdapter(option) })));           // no reason
    const prop = await proposeLink(envO, st, { ...base, adapter: fakeAdapter(option) });
    seq.push(prop.link.status);
    seq.push((await requireActiveLink(envO, st, "u_cand", "roles.grant", T0)).body.error);                                 // pending refused
    seq.push(await linkErr(() => activateLink(envO, st, { principalId: "u_cand", actorId: "u_ver", stepUp: stepOk, reason: "activate", now: T0 }))); // lifetime unset
    const envL = { ...envO, IDENTITY_LINK_LIFETIME_MS: "86400000" };   // fixture lifetime; the real one is an owner decision
    seq.push(await linkErr(() => activateLink(envL, st, { principalId: "u_cand", actorId: "u_cand", stepUp: stepOk, reason: "activate", now: T0 })));
    seq.push(await linkErr(() => activateLink(envL, st, { principalId: "u_cand", actorId: "u_ver", stepUp: { ok: false }, reason: "activate", now: T0 })));
    seq.push(await linkErr(() => activateLink(envL, st, { principalId: "u_cand", actorId: "u_third", stepUp: stepOk, reason: "activate", now: T0 })));
    const act = await activateLink(envL, st, { principalId: "u_cand", actorId: "u_ver", stepUp: stepOk, reason: "activate", now: T0 });
    seq.push(act.link.status, act.audit.action, !!act.audit.after.step_up);
    seq.push((await requireActiveLink(envL, st, "u_cand", "roles.grant", T0 + 1)).ok);
    seq.push((await requireActiveLink(envL, st, "u_other", "roles.grant", T0 + 1)).body.error);                            // another principal: no link
    seq.push(effectiveState(await st.get("u_cand"), act.link.expires_at - 1), effectiveState(await st.get("u_cand"), act.link.expires_at));
    seq.push((await requireActiveLink(envL, st, "u_cand", "roles.grant", act.link.expires_at)).body.error);
    const exp = await expireLink(envL, st, { principalId: "u_cand", now: act.link.expires_at });
    seq.push(exp.link.status, exp.audit.action, exp.audit.actor_id);
    const re = await proposeLink(envL, st, { ...base, adapter: fakeAdapter(option), now: act.link.expires_at + 1 });
    seq.push(re.link.status);
    await activateLink(envL, st, { principalId: "u_cand", actorId: "u_ver", stepUp: stepOk, reason: "re-verified", now: act.link.expires_at + 2 });
    const sus = await endLink(envL, st, { principalId: "u_cand", actorId: "u_owner", to: "suspended", reason: "fixture suspend", now: act.link.expires_at + 3 });
    seq.push(sus.link.status, (await requireActiveLink(envL, st, "u_cand", "roles.grant", act.link.expires_at + 4)).body.error);
    seq.push(await linkErr(() => endLink(envL, st, { principalId: "u_cand", actorId: "u_cand", to: "revoked", reason: "self", now: act.link.expires_at + 5 })));
    const rev = await endLink({}, st, { principalId: "u_cand", actorId: "u_owner", to: "revoked", reason: "fixture revoke", now: act.link.expires_at + 5 });
    seq.push(rev.link.status, rev.audit.action, (await requireActiveLink(envL, st, "u_cand", "roles.grant", act.link.expires_at + 6)).body.error);
    seq.push(await linkErr(() => proposeLink(envL, st, { ...base, adapter: fakeAdapter(option), now: act.link.expires_at + 7 })));
    seq.push(await linkErr(() => endLink(envL, st, { principalId: "u_cand", actorId: "u_owner", to: "revoked", reason: "again", now: act.link.expires_at + 8 })));
    const stored = JSON.stringify(st.all());
    seq.push(!/@|0x[0-9a-f]{40}/i.test(stored));
    outcomes[option] = seq.map((x) => (typeof x === "string" ? x.replace(option, "<option>") : x));
    check(`option ${option}: link carries the option and its method class, a reference only`, prop.link.option === option &&
      IDENTITY_OPTIONS[option].method_classes.includes(prop.link.method_class) && prop.link.record_ref === "test-record-0001" &&
      Object.keys(prop.link).sort().join() === "expires_at,method_class,option,principal_id,record_ref,status,updated_at,verified_at,verifier_id,version");
  }
  const expected = [
    "identity_option_mismatch", "verifier_is_candidate", "record_ref_invalid", "verification_failed", "reason_required",
    "pending", "identity_link_pending", "link_lifetime_unset", "verifier_is_candidate", "step_up_required", "activator_not_verifier",
    "active", "identity.link_activate", true, true, "identity_link_required", "active", "expired", "identity_link_expired",
    "expired", "identity.link_expire", "system:expiry", "pending", "suspended", "identity_link_suspended", "self_change",
    "revoked", "identity.link_revoke", "identity_link_revoked", "invalid_transition", "invalid_transition", true,
  ];
  for (const [option, seq] of Object.entries(outcomes)) {
    check(`option ${option}: the lifecycle refuses and allows exactly as the contract says`, JSON.stringify(seq) === JSON.stringify(expected),
      seq.map((x, i) => (x === expected[i] ? null : [i, x, expected[i]])).filter(Boolean));
  }
  check("the contract is option-neutral: identical outcomes for A, B and C", new Set(Object.values(outcomes).map((x) => JSON.stringify(x))).size === 1);
  {
    const st = memoryLinkStore();
    const envO = { IDENTITY_LINK_OPTION: "passkey" };
    await proposeLink(envO, st, { principalId: "u_c2", verifierId: "u_ver", recordRef: "test-record-0002", adapter: fakeAdapter("passkey"), evidence: "test-evidence", reason: "fixture", now: T0 });
    const a = (await st.get("u_c2"));
    await st.put({ ...a, status: "active", version: a.version + 1 }, a.version);
    check("concurrent writers: a stale version is refused (compare-and-set)", (await linkErr(() => st.put({ ...a, status: "revoked", version: a.version + 1 }, a.version))) === "version_conflict");
    check("a wallet change does not move a link: a new principal id starts at none", linkDecision(await st.get("u_c2_new_wallet"), T0).code === "identity_link_required");
  }

  check("no network request was attempted but the mails with a code", fetched === 0, fetched);
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\nauthz-identity-fields: ${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
