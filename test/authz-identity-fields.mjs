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

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 500)));
}

// ---- 1. static ---------------------------------------------------------------------
export const AUTHZ_MODULES = ["worker/lib/permissions.js", "worker/lib/roles.js", "worker/lib/admin.js", "worker/lib/step-up.js", "worker/lib/owner.js"];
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
check("the authorization modules exist on this base (permissions, roles, admin, step-up, owner)", present.length === AUTHZ_MODULES.length, AUTHZ_MODULES.filter((f) => !present.includes(f)));
const decisionFiles = fs.readdirSync("worker/lib").filter((f) => f.endsWith(".js")).map((f) => "worker/lib/" + f)
  .filter((f) => /export\s+(async\s+)?function\s+(authorize\w*|requirePermission|requirePrincipal|checkActions)\b/.test(fs.readFileSync(f, "utf8")));
check("every worker/lib module that exports an authorization decision is in the checked list", decisionFiles.every((f) => AUTHZ_MODULES.includes(f)), decisionFiles);
const sf = staticFindings(present);
check("no authorization module reads email, display name, alert channels or leads", sf.length === 0, sf);
const planted = staticFindings(["x.js"], () => 'const ok = user.email === "a@example.test";\n// email in a comment is fine\nconst p = "leads.read";\nSELECT destination FROM alert_channels');
check("the static check catches a planted email read and an alert-channel read, and ignores comments and permission names",
  planted.map((x) => x.kind).join() === "email,alert channels", planted);

// ---- 2. runtime ---------------------------------------------------------------------
const ORIGIN = "https://defiscoring.com";
const env = {
  HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new KV(), SESSION_HMAC_KEY: "test-session-key",
  ALLOWED_ORIGINS: ORIGIN, AUDIT_ENV: "test", AUTHZ_MODE: "roles",
};
const db = env.HEALTH_DB;
const ctx = { waitUntil() {} };
let fetched = 0;
const warn = console.warn; console.warn = (...a) => { if (!String(a[0]).startsWith("[authz] dual-mode disagreement")) warn(...a); };
globalThis.fetch = async () => { fetched++; return new Response("network disabled", { status: 599 }); };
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
  let channelWrites = 0;
  for (const [name, p] of Object.entries(P)) {
    env.AUTHZ_MODE = "roles";
    const r = await call("/api/alerts/channels", { cookie: p.cookie, method: "POST", body: { kind: "email", destination: dest[name] } });
    if (r.status === 200 || r.status === 201) channelWrites++;
  }
  const emails = (await db.prepare(`SELECT id, email FROM users WHERE id IN (${Object.values(P).map(() => "?").join(",")})`).bind(...Object.values(P).map((p) => p.id)).all()).results;
  check("the alert-channel path wrote users.email for every fixture principal", channelWrites === Object.keys(P).length && emails.every((u) => u.email), { channelWrites, emails: emails.map((u) => !!u.email) });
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

  check("no network request was attempted", fetched === 0, fetched);
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\nauthz-identity-fields: ${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
