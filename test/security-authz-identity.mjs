// Independent security probes for identity, sessions and wallet proofs.
//
// Every probe drives the real worker fetch handler (worker/index.js) or the
// real exported library function over the D1 shim (test/d1.mjs) and real
// migrations. Network is stubbed: any fetch the stub does not recognise
// throws. Identities are synthetic (example.com/.org/.net mailboxes, wallet
// keys filled with a constant byte as in test/flow.mjs).
//
// One line per check, prefixed with the criterion number:
//   PASS  [n] ...            the control exists and held
//   FAIL  [n] ... → detail   a real defect (re-confirmed against the code)
//   GAP   [n] ... → where    the control does not exist on main
import { createHash, generateKeyPairSync, sign as rsaSign } from "node:crypto";
import { readFileSync } from "node:fs";
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { D1, KV } from "./d1.mjs";
import worker from "../worker/index.js";
import {
  buildLogoutCookie, buildSessionCookie, mintNonce, toChecksumAddress, verifySiwe,
} from "../worker/lib/auth.js";
import { createIdentityCookie } from "../worker/handlers/account-session.js";
import { suiteResult } from "./lib/suite-result.mjs";

const ORIGIN = "https://app.example.com";
const CROSS = "https://site.example.net";      // allowed, but a different site
const HOST = new URL(ORIGIN).host;
const CALLBACK = ORIGIN + "/api/auth/google/callback";
const HMAC = "probe-hmac-key-0123456789";
const CLIENT_SECRET = "probe-google-client-secret";
const OWNER_EMAIL = "owner@example.com";

const transportKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" });
function makeEnv(db = new D1("./migrations")) {
  return {
    HEALTH_DB: db, DEFI_CACHE: new KV(), PROFILE_CACHE: new KV(),
    SESSION_HMAC_KEY: HMAC,
    ALLOWED_ORIGINS: ORIGIN + "," + CROSS,
    ACCOUNT_APP_ORIGIN: ORIGIN, ACCOUNT_API_ORIGIN: ORIGIN,
    AUTH_GOOGLE_ENABLED: "true", GOOGLE_CLIENT_ID: "probe.apps.googleusercontent.com", GOOGLE_CLIENT_SECRET: CLIENT_SECRET,
    AUTH_EMAIL_ENABLED: "true", GOOGLE_SA_EMAIL: "sender@example.com", GMAIL_SENDER: "sender@example.com",
    GOOGLE_SA_PRIVATE_KEY: transportKey,
    ADMIN_BOOTSTRAP_ADDRESS: null, // set below to a test key's address
    // Email-shaped role configuration that must NOT grant anything (#4).
    ADMIN_EMAILS: OWNER_EMAIL, ADMIN_EMAIL: OWNER_EMAIL, OWNER_EMAIL: OWNER_EMAIL,
  };
}
const env = makeEnv();
const db = env.HEALTH_DB;

// ---------------------------------------------------------------- results
let passed = 0, failed = 0, gaps = 0;
function check(c, name, ok, detail) {
  if (ok) { passed++; console.log(`PASS  [${c}] ${name}`); }
  else { failed++; console.log(`FAIL  [${c}] ${name}  → ${typeof detail === "string" ? detail : JSON.stringify(detail)}`); }
}
function gap(c, name, where) { gaps++; console.log(`GAP   [${c}] ${name}  → ${where}`); }

// ---------------------------------------------------------------- wallets
const keyFor = (n) => new Uint8Array(32).fill(n);
function addrFor(n) {
  const pub = secp256k1.getPublicKey(keyFor(n), false);
  return "0x" + Buffer.from(keccak_256(pub.slice(1))).toString("hex").slice(-40);
}
function personalSign(msg, n) {
  const enc = new TextEncoder();
  const mb = enc.encode(msg);
  const prefix = enc.encode(`\x19Ethereum Signed Message:\n${mb.length}`);
  const all = new Uint8Array(prefix.length + mb.length);
  all.set(prefix); all.set(mb, prefix.length);
  const sig = secp256k1.sign(keccak_256(all), keyFor(n));
  return "0x" + Buffer.from(sig.toCompactRawBytes()).toString("hex") + (27 + sig.recovery).toString(16).padStart(2, "0");
}
const LOGIN_STMT = "Sign in to DeFi Scoring to access your dashboard, alerts, and saved wallets.";
const LINK_STMT = "Link this wallet to your DeFi Scoring account.";
function siwe({ address, nonce, statement = LOGIN_STMT, chainId = 1, domain = HOST, exp = 300000 }) {
  const iso = (d) => new Date(d).toISOString().replace(/\.\d{3}Z$/, "Z");
  return [
    `${domain} wants you to sign in with your Ethereum account:`,
    toChecksumAddress(address), "", statement, "",
    `URI: https://${domain}/`, "Version: 1", `Chain ID: ${chainId}`, "Nonce: " + nonce,
    "Issued At: " + iso(Date.now()), "Expiration Time: " + iso(Date.now() + exp),
  ].join("\n");
}
env.ADMIN_BOOTSTRAP_ADDRESS = addrFor(0x09);

// ---------------------------------------------------------------- network stub
const { privateKey: idpKey, publicKey: idpPub } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...idpPub.export({ format: "jwk" }), use: "sig", alg: "RS256", kid: "probe" };
const b64j = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
const google = { codes: new Map(), tokenRequests: [], };
let lastMailCode = null;
let erc1271 = { result: "0x", chainIds: [] };
const fetchLog = [];
const originalFetch = globalThis.fetch;
globalThis.fetch = async (raw, opts = {}) => {
  const url = String(raw instanceof Request ? raw.url : raw);
  fetchLog.push(url);
  if (url === "https://oauth2.googleapis.com/token" && opts.body instanceof URLSearchParams && opts.body.get("grant_type") === "authorization_code") {
    // Google OIDC token endpoint: behaves like a real provider and enforces
    // PKCE against the challenge registered for this code.
    const body = opts.body;
    google.tokenRequests.push(Object.fromEntries(body));
    const entry = google.codes.get(body.get("code"));
    if (!entry) return Response.json({ error: "invalid_grant" }, { status: 400 });
    const s256 = createHash("sha256").update(body.get("code_verifier") || "").digest("base64url");
    if (s256 !== entry.challenge || body.get("redirect_uri") !== CALLBACK) return Response.json({ error: "invalid_grant" }, { status: 400 });
    const now = Math.floor(Date.now() / 1000);
    const claims = { iss: "https://accounts.google.com", aud: env.GOOGLE_CLIENT_ID, azp: env.GOOGLE_CLIENT_ID,
      exp: now + 3600, iat: now, sub: entry.sub, nonce: entry.nonce, email: entry.email, email_verified: true, ...(entry.claims || {}) };
    const payload = b64j({ alg: "RS256", kid: "probe" }) + "." + b64j(claims);
    return Response.json({ id_token: payload + "." + rsaSign("RSA-SHA256", Buffer.from(payload), idpKey).toString("base64url") });
  }
  if (url === "https://oauth2.googleapis.com/token") return Response.json({ access_token: "probe", expires_in: 3600 });
  if (url === "https://www.googleapis.com/oauth2/v3/certs") return Response.json({ keys: [jwk] });
  if (url.startsWith("https://gmail.googleapis.com/")) {
    const mime = Buffer.from(JSON.parse(opts.body).raw, "base64url").toString("utf8");
    lastMailCode = /Enter (\d{8}) in the DeFi Scoring sign-in form/.exec(mime)?.[1] || null;
    return Response.json({ id: "probe" });
  }
  if (url.startsWith("https://api.etherscan.io/")) {
    erc1271.chainIds.push(new URL(url).searchParams.get("chainid"));
    return Response.json({ jsonrpc: "2.0", id: 1, result: erc1271.result });
  }
  throw new Error("probe: unexpected network fetch to " + new URL(url).host);
};

// ---------------------------------------------------------------- HTTP helpers
let ipSeq = 1;
async function call(method, path, { body, cookie, origin = ORIGIN, headers = {}, e = env } = {}) {
  const h = { "user-agent": "probe-agent", "cf-connecting-ip": "198.51.100." + ((ipSeq++ % 250) + 1), ...headers };
  if (origin) h.origin = origin;
  if (cookie) h.cookie = cookie;
  if (body !== undefined) h["content-type"] = "application/json";
  const res = await worker.fetch(new Request(ORIGIN + path, {
    method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined, redirect: "manual",
  }), e, { waitUntil() {} });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
  const setCookies = res.headers.getSetCookie();
  return { status: res.status, json, text, headers: res.headers, setCookies, location: res.headers.get("location") };
}
const sessionSetCookie = (r) => r.setCookies.find((c) => c.startsWith("ds_session="));
const pair = (sc) => sc ? sc.split(";")[0] : null;
const sessionIdOf = (cookiePair) => cookiePair.slice("ds_session=".length).split(".")[0];
async function counts() {
  const out = {};
  for (const t of ["users", "sessions", "account_identities", "wallet_connections", "subscriptions"]) {
    out[t] = (await db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).first()).n;
  }
  return out;
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

async function siweLogin(n, { chainId, statement, origin, mutate } = {}) {
  const addr = addrFor(n);
  const nr = await call("GET", "/api/auth/nonce", { origin });
  // The message names the host the caller signed on. A cross-site caller on
  // an allowlisted origin signs for that host, not the apex.
  const domain = origin ? new URL(origin).host : HOST;
  let msg = siwe({ address: addr, nonce: nr.json.nonce, chainId, statement, domain });
  const sig = personalSign(msg, n);
  if (mutate) msg = mutate(msg);
  const vr = await call("POST", "/api/auth/verify", { body: { message: msg, signature: sig }, origin });
  return { addr, msg, sig, res: vr, cookie: pair(sessionSetCookie(vr)), setCookie: sessionSetCookie(vr) };
}
async function linkNonce(cookie) {
  return call("GET", "/api/auth/nonce?intent=link", { cookie, headers: { "sec-fetch-site": "same-origin" } });
}
async function walletLink(cookie, n, { nonce, statement = LINK_STMT, signer = n } = {}) {
  if (!nonce) nonce = (await linkNonce(cookie)).json.nonce;
  const msg = siwe({ address: addrFor(n), nonce, statement });
  const sig = personalSign(msg, signer);
  return { msg, sig, res: await call("POST", "/api/wallets/link", { cookie, body: { message: msg, signature: sig } }) };
}
async function setPro(userId) {
  await db.prepare("UPDATE subscriptions SET tier='pro' WHERE user_id=?").bind(userId).run();
}
async function me(cookie, e = env) { return call("GET", "/api/auth/me", { cookie, e }); }

// Email: start + verify through the worker.
async function emailStart(email, { cookie, intent } = {}) {
  lastMailCode = null;
  const r = await call("POST", "/api/auth/email/start", { body: { email, ...(intent ? { intent } : {}) }, cookie });
  return { res: r, challenge_id: r.json?.challenge_id, code: lastMailCode };
}
async function emailVerify(ch, cookie, code = ch.code) {
  return call("POST", "/api/auth/email/verify", { body: { challenge_id: ch.challenge_id, code }, cookie });
}
async function emailLogin(email) {
  const ch = await emailStart(email);
  const r = await emailVerify(ch);
  return { res: r, cookie: pair(sessionSetCookie(r)), setCookie: sessionSetCookie(r) };
}

// Google: start + callback through the worker.
let codeSeq = 0;
async function googleStart(sessionCookie, extraQuery = "") {
  const q = (sessionCookie ? "?intent=link" : "?x=1") + extraQuery;
  const r = await call("GET", "/api/auth/google/start" + q, { cookie: sessionCookie, origin: null, headers: { "sec-fetch-site": "same-origin" } });
  if (r.status !== 303 || !r.location?.startsWith("https://accounts.google.com/")) return { res: r };
  const url = new URL(r.location);
  const flowSetCookie = r.setCookies.find((c) => c.startsWith("__Host-ds_google_flow="));
  return { res: r, url, state: url.searchParams.get("state"), nonce: url.searchParams.get("nonce"),
    challenge: url.searchParams.get("code_challenge"), flowSetCookie, flowCookie: pair(flowSetCookie), sessionCookie };
}
function googleCode(flow, { sub, email = "person@example.org", claims, challenge } = {}) {
  const code = "probe-code-" + (++codeSeq);
  google.codes.set(code, { sub, email, nonce: flow.nonce, challenge: challenge || flow.challenge, claims });
  return code;
}
async function googleCallback(flow, query, { cookie } = {}) {
  const ck = cookie !== undefined ? cookie : [flow.flowCookie, flow.sessionCookie].filter(Boolean).join("; ");
  const qs = new URLSearchParams({ state: flow.state, ...query }).toString();
  return call("GET", "/api/auth/google/callback?" + qs, { cookie: ck || undefined, origin: null });
}
async function googleLogin(sub, opts = {}) {
  const flow = await googleStart(opts.sessionCookie);
  const r = await googleCallback(flow, { code: googleCode(flow, { sub, ...opts }) });
  return { flow, res: r, cookie: pair(sessionSetCookie(r)), setCookie: sessionSetCookie(r) };
}

function parseCookie(sc) {
  const parts = sc.split(";").map((s) => s.trim());
  const [name, ...v] = parts[0].split("=");
  const attrs = {};
  for (const p of parts.slice(1)) {
    const i = p.indexOf("=");
    attrs[(i < 0 ? p : p.slice(0, i)).toLowerCase()] = i < 0 ? true : p.slice(i + 1);
  }
  return { name, value: v.join("="), attrs };
}
const SENSITIVE = [
  [/\bat [\w.<>]+ \(|\.js:\d+:\d+/, "stack trace"],
  [/\b(SELECT|INSERT|UPDATE|DELETE)\b.*\b(FROM|INTO|SET|WHERE)\b/i, "SQL text"],
  [/no such table|no such column|SQLITE_|D1_ERROR|constraint failed/i, "database error text"],
  [new RegExp(HMAC + "|" + CLIENT_SECRET), "secret"],
  [/\.internal\b|localhost|127\.0\.0\.1|workers\.dev/i, "internal hostname"],
];
function leaks(text) {
  return SENSITIVE.filter(([re]) => re.test(text || "")).map(([, what]) => what);
}

// ================================================================ probes
async function c4() {
  const admin = await siweLogin(0x09);
  const adminId = admin.res.json?.user?.id;
  check(4, "bootstrap admin is derived from a wallet address only (ADMIN_BOOTSTRAP_ADDRESS)", admin.res.json?.user?.is_admin === true, admin.res.json);
  await db.prepare("UPDATE users SET email=? WHERE id=?").bind(OWNER_EMAIL, adminId).run();

  // Email sign-in with the admin's contact email AND the ADMIN_EMAILS-style env value.
  const em = await emailLogin(OWNER_EMAIL);
  const emMe = await me(em.cookie);
  check(4, "email sign-in as the admin's email / ADMIN_EMAILS value yields a separate, non-admin account",
    em.res.status === 200 && emMe.json?.user?.is_admin === false && emMe.json?.user?.id !== adminId, { s: em.res.status, me: emMe.json?.user });
  const emAdmin = await call("GET", "/api/admin/users", { cookie: em.cookie });
  check(4, "that email session is refused by /api/admin/* (403 not_admin)", emAdmin.status === 403 && emAdmin.json?.reason === "not_admin", emAdmin.json);

  // Google sign-in whose verified email claim equals the owner email.
  const g = await googleLogin("google-owner-lookalike", { email: OWNER_EMAIL });
  const gMe = await me(g.cookie);
  const gAdmin = await call("GET", "/api/admin/users", { cookie: g.cookie });
  check(4, "Google sign-in with verified email == owner email gets no admin access",
    gMe.json?.user?.is_admin === false && gMe.json?.user?.id !== adminId && gAdmin.status === 403, { me: gMe.json?.user, admin: gAdmin.status });

  // An ordinary account whose contact email equals the owner's stays ordinary.
  await db.prepare("UPDATE users SET email=? WHERE id=?").bind(OWNER_EMAIL, gMe.json.user.id).run();
  const gAdmin2 = await call("GET", "/api/admin/users", { cookie: g.cookie });
  check(4, "users.email equal to the owner email on another account grants nothing", gAdmin2.status === 403, gAdmin2.status);

  // Even an email identity attached to the admin row cannot open a session.
  await db.prepare("INSERT INTO account_identities (provider, subject, user_id) VALUES ('email', ?, ?)").bind("owner-alias@example.com", adminId).run();
  const before = (await counts()).sessions;
  const alias = await emailLogin("owner-alias@example.com");
  check(4, "an email identity bound to the admin row is refused (no walletless admin session)",
    alias.res.status === 503 && !alias.cookie && (await counts()).sessions === before, { s: alias.res.status, body: alias.res.json });
  await db.prepare("DELETE FROM account_identities WHERE subject=?").bind("owner-alias@example.com").run();

  // Static: no email-based role source anywhere in worker/.
  const srcs = ["worker/lib/admin.js", "worker/lib/auth.js", "worker/handlers/account-session.js", "worker/index.js",
    ...["alerts", "audit", "backfill", "health", "leads", "provider-registry", "retention", "subscriptions", "users"].map((f) => `worker/handlers/admin/${f}.js`)];
  const hits = srcs.filter((f) => /ADMIN_EMAIL|OWNER_EMAIL|admin_emails|owner_email/i.test(readFileSync(f, "utf8")));
  check(4, "no ADMIN_EMAILS/OWNER_EMAIL-style role source in admin/auth code; requireAdmin checks users.is_admin === 1 only",
    hits.length === 0 && /auth\.user\.is_admin !== 1/.test(readFileSync("worker/lib/admin.js", "utf8")), hits);
  return admin;
}

async function c5() {
  // Email identity -> the user row named in account_identities.
  const mbox = "binding@example.org";
  const a = await emailLogin(mbox);
  const aMe = await me(a.cookie);
  const idRow = await db.prepare("SELECT user_id FROM account_identities WHERE provider='email' AND subject=?").bind(mbox).first();
  check(5, "email sign-in session principal == account_identities owner", aMe.json?.user?.id === idRow?.user_id, { me: aMe.json?.user?.id, row: idRow });
  // Another account whose contact email equals the mailbox does not capture it.
  const other = await googleLogin("binding-other-sub", { email: mbox });
  const otherId = (await me(other.cookie)).json.user.id;
  await db.prepare("UPDATE users SET email=? WHERE id=?").bind(mbox, otherId).run();
  const again = await emailLogin(mbox);
  check(5, "repeat email sign-in returns the same principal even when another user has users.email == mailbox",
    (await me(again.cookie)).json?.user?.id === idRow.user_id && idRow.user_id !== otherId, { otherId });

  // Google: subject, not email, decides the principal.
  const g1 = await googleLogin("subject-5", { email: "g5@example.org" });
  const g1Id = (await me(g1.cookie)).json.user.id;
  const g2 = await googleLogin("subject-5", { email: "renamed-g5@example.org" });
  const g3 = await googleLogin("subject-5-other", { email: "g5@example.org" });
  check(5, "Google principal is keyed by sub: same sub → same user; same email, other sub → different user",
    (await me(g2.cookie)).json.user.id === g1Id && (await me(g3.cookie)).json.user.id !== g1Id, {});

  // Linking an email into a Google account binds later email sign-ins to that account.
  const linkMbox = "linked-5@example.org";
  const ch = await emailStart(linkMbox, { cookie: g1.cookie, intent: "link" });
  const lv = await emailVerify(ch, g1.cookie);
  const after = await emailLogin(linkMbox);
  check(5, "email linked to a Google account signs in to that same user id",
    lv.status === 200 && (await me(after.cookie)).json?.user?.id === g1Id, { link: lv.status });

  // Wallet: a linked (non-primary) wallet signs in to its owner.
  const w = await siweLogin(0x21);
  const wId = w.res.json.user.id;
  await setPro(wId);
  const link = await walletLink(w.cookie, 0x22);
  const viaLinked = await siweLogin(0x22);
  const s = await db.prepare("SELECT user_id, wallet_address FROM sessions WHERE id=?").bind(sessionIdOf(viaLinked.cookie)).first();
  check(5, "SIWE with a linked wallet creates a session for the owning user (sessions.user_id/wallet_address)",
    link.res.json?.success && s?.user_id === wId && s?.wallet_address === addrFor(0x22), { link: link.res.json, s });
}

async function c6() {
  // Owner of a mailbox and a Google subject.
  const owner = await emailLogin("owned-6@example.net");
  const ownerId = (await me(owner.cookie)).json.user.id;
  const gOwner = await googleLogin("owned-sub-6", { email: "g6@example.net" });
  const gOwnerId = (await me(gOwner.cookie)).json.user.id;
  const wOwner = await siweLogin(0x31);
  // Attacker account, fresh session.
  const atk = await googleLogin("attacker-6", { email: "attacker6@example.net" });
  const atkId = (await me(atk.cookie)).json.user.id;
  await setPro(atkId);

  const ch = await emailStart("owned-6@example.net", { cookie: atk.cookie, intent: "link" });
  const v = await emailVerify(ch, atk.cookie);
  const stillOwner = await db.prepare("SELECT user_id FROM account_identities WHERE provider='email' AND subject=?").bind("owned-6@example.net").first();
  check(6, "linking an email owned by another user is refused (409 linked_conflict) and ownership is unchanged",
    v.status === 409 && v.json?.error === "linked_conflict" && stillOwner.user_id === ownerId, { s: v.status, b: v.json });

  const gflow = await googleStart(atk.cookie);
  const gres = await googleCallback(gflow, { code: googleCode(gflow, { sub: "owned-sub-6" }) });
  const gStill = await db.prepare("SELECT user_id FROM account_identities WHERE provider='google' AND subject=?").bind("owned-sub-6").first();
  check(6, "linking a Google subject owned by another user is refused (auth_error=linked_conflict)",
    gres.location === ORIGIN + "/account/?auth_error=linked_conflict" && gStill.user_id === gOwnerId, gres.location);

  const wl = await walletLink(atk.cookie, 0x31);
  const wStill = await db.prepare("SELECT user_id FROM wallet_connections WHERE wallet_address=?").bind(addrFor(0x31)).first();
  check(6, "linking a wallet owned by another user is refused (409 wallet_owned_by_another_user)",
    wl.res.status === 409 && wl.res.json?.error === "wallet_owned_by_another_user" && wStill.user_id === wOwner.res.json.user.id, wl.res.json);

  // Link proof is bound to the session that started it.
  const other = await emailLogin("other-6@example.net");
  const ch2 = await emailStart("fresh-6@example.net", { cookie: atk.cookie, intent: "link" });
  const v2 = await emailVerify(ch2, other.cookie);
  check(6, "an email link code started by session A cannot be completed by session B (403)", v2.status === 403, v2.json);
  const ln = (await linkNonce(atk.cookie)).json.nonce;
  const cross = await walletLink(other.cookie, 0x33, { nonce: ln });
  check(6, "a wallet-link nonce minted for session A is refused on session B", cross.res.status === 401 && cross.res.json?.error === "unknown_or_expired_nonce", cross.res.json);
  const gA = await googleStart(atk.cookie);
  const gB = await googleCallback(gA, { code: googleCode(gA, { sub: "fresh-sub-6" }) }, { cookie: [gA.flowCookie, other.cookie].join("; ") });
  check(6, "a Google link flow started by session A cannot complete on session B (auth_error=reauth)",
    gB.location === ORIGIN + "/account/?auth_error=reauth" && !(await db.prepare("SELECT 1 FROM account_identities WHERE subject='fresh-sub-6'").first()), gB.location);

  // Recent factor required.
  const stale = await emailLogin("stale-6@example.net");
  await db.prepare("UPDATE sessions SET created_at = ? WHERE id = ?").bind(Date.now() - 11 * 60 * 1000, sessionIdOf(stale.cookie)).run();
  const s1 = await call("POST", "/api/auth/email/start", { body: { email: "x6@example.net", intent: "link" }, cookie: stale.cookie });
  const s2 = await linkNonce(stale.cookie);
  const s3 = await googleStart(stale.cookie);
  const s4 = await call("POST", "/api/wallets/link", { cookie: stale.cookie, body: { message: "x", signature: "0x00" } });
  check(6, "link requires a recent factor (session > 10 min old): email start 403, link nonce 403, Google start reauth, wallet link 403",
    s1.status === 403 && s2.status === 403 && s3.res.location === ORIGIN + "/account/?auth_error=reauth" && s4.status === 403,
    { email: s1.status, nonce: s2.status, google: s3.res.location, wallet: s4.status });
  const anon = await call("POST", "/api/auth/email/start", { body: { email: "x6@example.net", intent: "link" } });
  const anonN = await linkNonce(null);
  check(6, "link without any session is refused (email 403, link nonce 401)", anon.status === 403 && anonN.status === 401, { e: anon.status, n: anonN.status });

  // A session that went stale between link start and completion.
  const mid = await emailLogin("mid-6@example.net");
  const ch3 = await emailStart("midlink-6@example.net", { cookie: mid.cookie, intent: "link" });
  await db.prepare("UPDATE sessions SET created_at = ? WHERE id = ?").bind(Date.now() - 11 * 60 * 1000, sessionIdOf(mid.cookie)).run();
  const v3 = await emailVerify(ch3, mid.cookie);
  check(6, "link completion re-checks the recent factor at write time (403 when it lapsed mid-flow)",
    v3.status === 403 && !(await db.prepare("SELECT 1 FROM account_identities WHERE subject='midlink-6@example.net'").first()), v3.json);
}

async function c7() {
  const MAX = 30 * 24 * 3600;
  const std = (a) => a.path === "/" && a.httponly === true && a.secure === true;
  const w = await siweLogin(0x41);
  const wc = parseCookie(w.setCookie);
  check(7, `SIWE session cookie (same-site): Path=/; HttpOnly; Secure; SameSite=${wc.attrs.samesite}; Max-Age=${wc.attrs["max-age"]}`,
    std(wc.attrs) && wc.attrs.samesite === "Lax" && Number(wc.attrs["max-age"]) > 0 && Number(wc.attrs["max-age"]) <= MAX, w.setCookie);
  const x = await siweLogin(0x42, { origin: CROSS });
  const xc = x.setCookie && parseCookie(x.setCookie);
  check(7, `SIWE session cookie (cross-site caller): SameSite=${xc?.attrs.samesite}; Partitioned=${!!xc?.attrs.partitioned}; Secure; HttpOnly; Path=/; bounded Max-Age`,
    xc && std(xc.attrs) && xc.attrs.samesite === "None" && xc.attrs.partitioned === true && Number(xc.attrs["max-age"]) <= MAX, x.setCookie || x.res.json);

  const e = await emailLogin("cookie-7@example.com");
  const ec = parseCookie(e.setCookie);
  check(7, `email identity cookie (createIdentityCookie): Path=/; HttpOnly; Secure; SameSite=${ec.attrs.samesite}; Max-Age=${ec.attrs["max-age"]}`,
    std(ec.attrs) && ec.attrs.samesite === "Lax" && Number(ec.attrs["max-age"]) > 0 && Number(ec.attrs["max-age"]) <= MAX, e.setCookie);

  const flow = await googleStart(null);
  const fc = parseCookie(flow.flowSetCookie);
  check(7, `Google state/PKCE binding cookie: __Host- prefix; Path=/; HttpOnly; Secure; SameSite=${fc.attrs.samesite}; Max-Age=${fc.attrs["max-age"]}; no Domain`,
    fc.name.startsWith("__Host-") && std(fc.attrs) && fc.attrs.samesite === "Lax" && fc.attrs.domain === undefined &&
    Number(fc.attrs["max-age"]) > 0 && Number(fc.attrs["max-age"]) <= 600, flow.flowSetCookie);
  const cb = await googleCallback(flow, { code: googleCode(flow, { sub: "cookie-7" }) });
  const clear = cb.setCookies.find((c) => c.startsWith("__Host-ds_google_flow="));
  const gc = parseCookie(sessionSetCookie(cb));
  check(7, "Google callback clears the flow cookie (Max-Age=0, same attributes) and sets a session cookie with the same attributes",
    clear && parseCookie(clear).attrs["max-age"] === "0" && std(parseCookie(clear).attrs) && std(gc.attrs) && gc.attrs.samesite === "Lax" &&
    Number(gc.attrs["max-age"]) <= MAX, cb.setCookies);

  // Linked-identity cookie keeps the remaining lifetime of the linking session.
  // (one identity per provider per user, so link an email into the wallet account)
  const ch = await emailStart("cookie7-link@example.com", { cookie: w.cookie, intent: "link" });
  await db.prepare("UPDATE sessions SET expires_at = ? WHERE id = ?").bind(Date.now() + 3600_000, sessionIdOf(w.cookie)).run();
  const lv = await emailVerify(ch, w.cookie);
  const lc = parseCookie(sessionSetCookie(lv));
  check(7, `link-completion cookie reuses the session with remaining lifetime (Max-Age=${lc.attrs["max-age"]} ≤ 3600)`,
    std(lc.attrs) && Number(lc.attrs["max-age"]) > 0 && Number(lc.attrs["max-age"]) <= 3600 && lc.value === w.cookie.slice("ds_session=".length), sessionSetCookie(lv) || lv.json);

  const lo = parseCookie(buildLogoutCookie({}));
  const loX = parseCookie(buildLogoutCookie({ crossSite: true }));
  const bs = parseCookie(buildSessionCookie("t", {}));
  check(7, "buildSessionCookie/buildLogoutCookie share Path/HttpOnly/Secure/SameSite so the delete targets the same cookie",
    std(lo.attrs) && lo.attrs.samesite === bs.attrs.samesite && lo.attrs["max-age"] === "0" && loX.attrs.samesite === "None" && loX.attrs.partitioned === true, { lo, loX });
}

async function c8() {
  const flow = await googleStart(null);
  const code = googleCode(flow, { sub: "state-8" });
  const first = await googleCallback(flow, { code });
  const n = google.tokenRequests.length;
  const second = await googleCallback(flow, { code });
  check(8, "Google callback state is single-use: replay of the same state+cookie fails without a token exchange",
    first.location === ORIGIN + "/account/?signin=google" && second.location === ORIGIN + "/account/?auth_error=google" &&
    !sessionSetCookie(second) && google.tokenRequests.length === n, { first: first.location, second: second.location });

  const raceFlow = await googleStart(null);
  const rc = googleCode(raceFlow, { sub: "state-8-race" });
  const [r1, r2] = await Promise.all([googleCallback(raceFlow, { code: rc }), googleCallback(raceFlow, { code: rc })]);
  const okCount = [r1, r2].filter((r) => r.location?.endsWith("signin=google")).length;
  check(8, "concurrent double-callback with one state yields exactly one session", okCount === 1, [r1.location, r2.location]);

  const a = await googleStart(null), b = await googleStart(null);
  const swapped = await googleCallback(a, { code: googleCode(a, { sub: "state-8-x" }) }, { cookie: b.flowCookie });
  check(8, "state from flow A with the binding cookie of flow B is refused", swapped.location === ORIGIN + "/account/?auth_error=google", swapped.location);
  const exp = await googleStart(null);
  await db.prepare("UPDATE auth_google_states SET expires_at = 0").run();
  const ex = await googleCallback(exp, { code: googleCode(exp, { sub: "state-8-exp" }) });
  check(8, "an expired state is refused", ex.location === ORIGIN + "/account/?auth_error=google", ex.location);
}

async function c9() {
  const flow = await googleStart(null);
  const n0 = google.tokenRequests.length;
  const r = await googleCallback(flow, { code: googleCode(flow, { sub: "pkce-9" }), code_verifier: "attacker-supplied-verifier-value-000000000" });
  const tr = google.tokenRequests[n0];
  const s256 = tr && createHash("sha256").update(tr.code_verifier).digest("base64url");
  check(9, "authorize request uses S256 and the token request carries the server-stored verifier matching that challenge",
    flow.url.searchParams.get("code_challenge_method") === "S256" && tr && s256 === flow.challenge && r.location.endsWith("signin=google"), { tr });
  check(9, "a client-supplied code_verifier query parameter is ignored (worker sends its own)",
    tr && tr.code_verifier !== "attacker-supplied-verifier-value-000000000", tr?.code_verifier);
  check(9, "the verifier never leaves the server: not in the authorize URL, not the binding cookie value",
    !flow.url.searchParams.has("code_verifier") && flow.flowCookie.split("=")[1] !== tr?.code_verifier, {});

  // Provider rejects a verifier mismatch (code issued against another challenge) → worker fails closed.
  const mm = await googleStart(null);
  const c0 = await counts();
  const mr = await googleCallback(mm, { code: googleCode(mm, { sub: "pkce-9-mismatch", challenge: "A".repeat(43) }) });
  check(9, "a verifier mismatch rejected by the token endpoint ends in auth_error and no session/user",
    mr.location === ORIGIN + "/account/?auth_error=google" && !sessionSetCookie(mr) && same(c0, await counts()), mr.location);

  // Missing / altered verifier binding cookie → no token exchange at all.
  const miss = await googleStart(null);
  const n1 = google.tokenRequests.length;
  const m1 = await googleCallback(miss, { code: googleCode(miss, { sub: "pkce-9-missing" }) }, { cookie: "" });
  const alt = await googleStart(null);
  const flipped = alt.flowCookie.slice(0, -1) + (alt.flowCookie.endsWith("A") ? "B" : "A");
  const m2 = await googleCallback(alt, { code: googleCode(alt, { sub: "pkce-9-altered" }) }, { cookie: flipped });
  check(9, "missing or altered binding cookie (which selects the stored verifier) is refused before any token request",
    m1.location === ORIGIN + "/account/?auth_error=google" && m2.location === ORIGIN + "/account/?auth_error=google" &&
    google.tokenRequests.length === n1, { m1: m1.location, m2: m2.location });
}

async function c10_11() {
  // Worker: every redirect target is fixed; no request parameter chooses it.
  const evilQ = "&next=%2F%2Fevil.example&return_to=https%3A%2F%2Fevil.example%2F&redirect_uri=https%3A%2F%2Fevil.example%2Fcb&redirect=%2F%5Cevil.example";
  const st = await googleStart(null, evilQ);
  check(10, "Google start ignores next/return_to/redirect_uri: redirect_uri is the fixed callback, target is accounts.google.com",
    st.url?.origin === "https://accounts.google.com" && st.url.searchParams.get("redirect_uri") === CALLBACK, st.res.location);
  const cb = await googleCallback(st, { code: googleCode(st, { sub: "redir-10" }), next: "//evil.example", return_to: "https://evil.example/", redirect_uri: "https://evil.example/" });
  const bad = await call("GET", "/api/auth/google/callback?state=x&next=%2F%2Fevil.example", { origin: null });
  const badIntent = await call("GET", "/api/auth/google/start?intent=%2F%2Fevil.example", { origin: null });
  const locs = [cb.location, bad.location, badIntent.location];
  check(10, "post-login/failure redirects from the worker stay on the app origin (/account/…) whatever the query says",
    locs.every((l) => l && new URL(l).origin === ORIGIN && new URL(l).pathname === "/account/"), locs);

  // Client: the only user-controlled return destination is ?next= in assets/js/account-login.js.
  const src = readFileSync("assets/js/account-login.js", "utf8");
  const start = src.indexOf("function appDestination(path)");
  let depth = 0, end = -1;
  for (let i = src.indexOf("{", start); i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}" && --depth === 0) { end = i + 1; break; }
  }
  const appDestination = new Function("location", src.slice(start, end) + "\nreturn appDestination;")({ origin: ORIGIN });
  const external = ["https://evil.example/dashboard/", "http://evil.example/dashboard/", "evil.example/dashboard/",
    "javascript:alert(1)", "data:text/html,x", "https:evil.example/dashboard/"];
  const extOut = external.map((p) => [p, appDestination(p)]);
  check(10, "client return destination (appDestination) rejects external hosts and non-http schemes",
    extOut.every(([, o]) => o === null), extOut.filter(([, o]) => o !== null));
  const tricky = ["//evil.example/dashboard/", "/\\evil.example/dashboard/", "\\\\evil.example/dashboard/", "/\\/evil.example/dashboard/",
    "\\/evil.example/dashboard/", "/\t/evil.example/dashboard/", "/\n/evil.example/dashboard/", " //evil.example/dashboard/",
    "/%2F%2Fevil.example/dashboard/", "/%2F/evil.example/", "/%5Cevil.example/dashboard/", "%2F%2Fevil.example/dashboard/",
    "/%252F%252Fevil.example/", "/dashboard/../\\evil.example/", "/dashboard/%2E%2E/%2F%2Fevil.example",
    "/ /evil.example/", "/。/evil.example", "///evil.example/dashboard/"];
  const tOut = tricky.map((p) => {
    const o = appDestination(p);
    // A non-null answer is only acceptable if it resolves on the app origin.
    return [JSON.stringify(p), o, o === null || new URL(o, ORIGIN).origin === ORIGIN];
  });
  check(11, "client return destination rejects protocol-relative, backslash, control-char and percent-encoded host forms",
    tOut.every(([, , ok]) => ok), tOut.filter(([, , ok]) => !ok));
  // Same input as the page sees it: ?next= is percent-decoded once by URLSearchParams.
  const encodedQueries = ["next=%2F%2Fevil.example%2F", "next=%2F%5Cevil.example%2F", "next=%252F%252Fevil.example", "next=%09%2F%2Fevil.example"];
  const qOut = encodedQueries.map((q) => [q, appDestination(new URLSearchParams(q).get("next"))]);
  check(11, "encoded ?next= values (as decoded by URLSearchParams) never resolve off-origin",
    qOut.every(([, o]) => o === null || new URL(o, ORIGIN).origin === ORIGIN), qOut);
  const okOut = ["/dashboard/", "/research/?band=low"].map((p) => appDestination(p));
  // The admin console (#125) is an app page: signing in may lead back to it, and to nothing that only looks like it.
  const adminOk = ["/admin/", "/admin", "/admin/nodes/?id=ep_1"], adminNo = ["/administrator/", "/admin.evil.example/", "/adminx", "/api/admin/users", "/admin/../api/admin/users",
    "/admin/%2e%2e/api/admin/users", "//evil.example/admin/", "/\\evil.example/admin/", "https://evil.example/admin/", "/account/?next=/admin/"];
  const adminOut = [...adminOk, ...adminNo.slice(0, -1)].map((p) => [p, appDestination(p)]);
  check(10, "the admin pages are accepted as they are; look-alikes, the API and other hosts are not",
    adminOut.every(([p, o]) => o === (adminOk.includes(p) ? p : null)) && appDestination(adminNo.at(-1)) === null, adminOut);
  check(10, "same-origin app pages are still accepted (control is not vacuous)", okOut[0] === "/dashboard/" && okOut[1] === "/research/?band=low", okOut);
}

async function c12() {
  for (const [label, login] of [["SIWE", () => siweLogin(0x51)], ["email", () => emailLogin("logout-12@example.org")], ["Google", () => googleLogin("logout-12")]]) {
    const s = await login();
    const sid = sessionIdOf(s.cookie);
    const lo = await call("POST", "/api/auth/logout", { cookie: s.cookie });
    const row = await db.prepare("SELECT 1 AS x FROM sessions WHERE id=?").bind(sid).first();
    const replay = await me(s.cookie);
    const clear = sessionSetCookie(lo) && parseCookie(sessionSetCookie(lo));
    check(12, `${label} logout deletes the sessions row, the old cookie no longer authenticates, and ds_session is cleared (Max-Age=0; Path=/; HttpOnly; Secure)`,
      lo.status === 200 && !row && replay.status === 401 && clear?.attrs["max-age"] === "0" && clear.value === "" &&
      clear.attrs.path === "/" && clear.attrs.httponly && clear.attrs.secure, { lo: lo.status, row, replay: replay.status, clear: sessionSetCookie(lo) });
  }
  const x = await siweLogin(0x52, { origin: CROSS });
  const lo = await call("POST", "/api/auth/logout", { cookie: x.cookie, origin: CROSS });
  const c = parseCookie(sessionSetCookie(lo));
  check(12, "cross-site logout clear-cookie matches the cross-site session cookie (SameSite=None; Partitioned; Max-Age=0)",
    c.attrs.samesite === "None" && c.attrs.partitioned === true && c.attrs["max-age"] === "0", sessionSetCookie(lo));
  // Logout of one session leaves other sessions of the same user alone (scope is the session row).
  const a1 = await siweLogin(0x53), a2 = await siweLogin(0x53);
  await call("POST", "/api/auth/logout", { cookie: a1.cookie });
  check(12, "logout revokes only the presented session", (await me(a1.cookie)).status === 401 && (await me(a2.cookie)).status === 200, {});
}

async function c13() {
  const cases = [];
  const run = async (label, fn) => {
    const before = await counts();
    const r = await fn();
    const after = await counts();
    cases.push(label);
    check(13, `denied login creates no users/sessions/identities/wallets/subscriptions: ${label}`, same(before, after) && !(r && sessionSetCookie(r)), { before, after });
  };
  await run("Google error=access_denied", async () => { const f = await googleStart(null); return googleCallback(f, { error: "access_denied" }); });
  await run("Google bad state", async () => { const f = await googleStart(null); f.state = "A".repeat(43); return googleCallback(f, { code: "x" }); });
  await run("Google invalid id_token claims (email_verified=false)", async () => {
    const f = await googleStart(null); return googleCallback(f, { code: googleCode(f, { sub: "deny-13", claims: { email_verified: false } }) });
  });
  await run("SIWE bad signature (other key)", async () => {
    const nr = await call("GET", "/api/auth/nonce"); const m = siwe({ address: addrFor(0x61), nonce: nr.json.nonce });
    return call("POST", "/api/auth/verify", { body: { message: m, signature: personalSign(m, 0x62) } });
  });
  await run("SIWE expired nonce", async () => {
    const nr = await call("GET", "/api/auth/nonce");
    await db.prepare("UPDATE siwe_nonces SET expires_at = 0 WHERE nonce = ?").bind(nr.json.nonce).run();
    const m = siwe({ address: addrFor(0x63), nonce: nr.json.nonce });
    return call("POST", "/api/auth/verify", { body: { message: m, signature: personalSign(m, 0x63) } });
  });
  await run("SIWE expired message", async () => {
    const nr = await call("GET", "/api/auth/nonce"); const m = siwe({ address: addrFor(0x64), nonce: nr.json.nonce, exp: -1000 });
    return call("POST", "/api/auth/verify", { body: { message: m, signature: personalSign(m, 0x64) } });
  });
  await run("email wrong code", async () => {
    const ch = await emailStart("deny-13@example.org"); return emailVerify(ch, undefined, ch.code === "00000000" ? "00000001" : "00000000");
  });
  await run("email expired challenge", async () => {
    const ch = await emailStart("deny-13b@example.org");
    await db.prepare("UPDATE auth_email_challenges SET expires_at = 0 WHERE id = ?").bind(ch.challenge_id).run();
    return emailVerify(ch);
  });
}

async function c14() {
  // A D1 binding that is down: every statement throws.
  const downDb = { prepare() { throw new Error("D1_ERROR: Network connection lost."); }, batch() { throw new Error("D1_ERROR: Network connection lost."); } };
  const down = { ...env, HEALTH_DB: downDb };
  const live = await siweLogin(0x71);
  const isRedirect = (s) => s >= 300 && s < 400;
  const meDown = await me(live.cookie, down);
  check(14, `session lookup with D1 down answers a terminal status, not a redirect (/api/auth/me → ${meDown.status})`, !isRedirect(meDown.status) && !meDown.location, meDown.status);
  const gs = await call("GET", "/api/auth/google/start", { origin: null, e: down });
  check(14, `Google start with D1 down → ${gs.status} (terminal, not a redirect into the provider)`, !isRedirect(gs.status), { s: gs.status, loc: gs.location });
  const fl = await googleStart(null);
  const gc = await call("GET", "/api/auth/google/callback?state=" + fl.state + "&code=x", { cookie: fl.flowCookie, origin: null, e: down });
  check(14, "Google callback with D1 down → one redirect to /account/?auth_error=google (an error page that does not auto-restart sign-in)",
    gc.location === ORIGIN + "/account/?auth_error=google", gc.location);
  // The account page only auto-navigates when signed in and never when auth_error is present.
  const page = readFileSync("assets/js/account-login.js", "utf8");
  const autoNav = [...page.matchAll(/location\.(replace|assign)\(([^)]*)\)/g)].map((m) => m[0]);
  check(14, "account page: the only automatic navigations are to a validated same-origin destination after sign-in, or to Google on an explicit click",
    /if \(session\.isSignedIn && !session\.sessionExpired && destination && !query\.has\("auth_error"\)\)/.test(page) && autoNav.length === 3 &&
    autoNav.filter((s) => s.includes("destination")).length === 2, autoNav);
  const vDown = await call("POST", "/api/auth/verify", { body: { message: live.msg, signature: live.sig }, e: down });
  check(14, `SIWE verify with D1 down → ${vDown.status} JSON, no cookie, no redirect`, !isRedirect(vDown.status) && !sessionSetCookie(vDown), vDown.status);

  // Missing sessions table.
  const broken = makeEnv();
  broken.ADMIN_BOOTSTRAP_ADDRESS = env.ADMIN_BOOTSTRAP_ADDRESS;
  const pre = await siweLogin(0x72);
  await broken.HEALTH_DB.exec("DROP TABLE sessions");
  const meMissing = await me(pre.cookie, broken);
  check(14, `missing sessions table: /api/auth/me → ${meMissing.status}, not a redirect`, !isRedirect(meMissing.status), meMissing.status);
  return { meDown, meMissing, vDown, broken };
}

async function c15() {
  const a = 0x81, b = 0x82;
  const nr = await call("GET", "/api/auth/nonce");
  const msg = siwe({ address: addrFor(b), nonce: nr.json.nonce });
  const r = await call("POST", "/api/auth/verify", { body: { message: msg, signature: personalSign(msg, a) } });
  const bUser = await db.prepare("SELECT 1 AS x FROM users WHERE primary_wallet=?").bind(addrFor(b)).first();
  check(15, "login: key A signing a message naming address B is refused (401) and B gets no account", r.status === 401 && r.json?.error === "signature_address_mismatch" && !bUser, r.json);

  const owner = await siweLogin(0x83);
  await setPro(owner.res.json.user.id);
  const bad = await walletLink(owner.cookie, b, { signer: a });
  const bRow = await db.prepare("SELECT 1 AS x FROM wallet_connections WHERE wallet_address=?").bind(addrFor(b)).first();
  check(15, "wallet link: key A signing for address B is refused and nothing is stored", bad.res.status === 401 && !bRow, bad.res.json);
  const good = await walletLink(owner.cookie, 0x84);
  const stored = await db.prepare("SELECT wallet_address, user_id FROM wallet_connections WHERE wallet_address=?").bind(addrFor(0x84)).first();
  check(15, "wallet link stores exactly the signer's address on the signed-in user", good.res.json?.success && stored?.wallet_address === addrFor(0x84) && stored.user_id === owner.res.json.user.id, stored);
  const loginAddr = (await db.prepare("SELECT wallet_address FROM sessions WHERE id=?").bind(sessionIdOf(owner.cookie)).first()).wallet_address;
  check(15, "SIWE session row records the signer's address", loginAddr === addrFor(0x83), loginAddr);
  // Address line tampered after signing.
  const t = await siweLogin(0x85, { mutate: (m) => m.replace(toChecksumAddress(addrFor(0x85)), toChecksumAddress(addrFor(0x86))) });
  check(15, "editing the address line after signing is refused", t.res.status === 401, t.res.json);
}

async function c16() {
  const odd = await siweLogin(0x91, { chainId: 424242 });
  for (const [cid, label] of [["0", "zero"], ["abc", "non-numeric"]]) {
    const r = await siweLogin(0x92, { mutate: (m) => m.replace("Chain ID: 1", "Chain ID: " + cid) });
    check(16, `Chain ID must be a positive integer (${label} refused)`, r.res.status === 401 && r.res.json?.error === "malformed_siwe_message", r.res.json);
  }
  const tam = await siweLogin(0x93, { mutate: (m) => m.replace("Chain ID: 1", "Chain ID: 10") });
  check(16, "Chain ID is covered by the signature (changing it after signing is refused)", tam.res.status === 401, tam.res.json);
  check(16, "an EOA login naming a chain the service does not know is refused, with no session", odd.res.status === 401 && odd.res.json?.error === "unsupported_chain" && !odd.cookie, odd.res);
  const known = await siweLogin(0x91, { chainId: 10 });
  check(16, "control: the same login naming a supported chain (10) is accepted", known.res.status === 200 && !!known.cookie, known.res);
  const sess = await db.prepare("SELECT * FROM sessions WHERE id=?").bind(sessionIdOf(known.cookie)).first();
  if (sess && !("chain_id" in sess)) {
    gap(16, "the session and wallet_connections rows record no chain: the principal is the bare address on every chain",
      "migrations/0015_account_identities.sql sessions/wallet_connections; worker/lib/auth.js createSession, worker/handlers/wallets.js handleWalletLink");
  }
  // EIP-1271 path, driven through the real verifySiwe with stubbed RPC (no network).
  const e2 = { HEALTH_DB: new D1("./migrations"), ETHERSCAN_API_KEY: "probe-key" };
  const contract = addrFor(0x94);
  async function contractVerify(chainId) {
    const { nonce } = await mintNonce(e2);
    const m = siwe({ address: contract, nonce, chainId });
    erc1271 = { result: "0x1626ba7e" + "0".repeat(56), chainIds: [] };
    const r = await verifySiwe(e2, { message: m, signature: personalSign(m, 0x95), expectedDomains: [HOST] });
    return { r, chainIds: erc1271.chainIds };
  }
  const k = await contractVerify(10);
  check(16, "EIP-1271 verification for a supported chain (10) queries that chain", k.r.ok && k.chainIds[0] === "10", k);
  const u = await contractVerify(424242);
  check(16, "EIP-1271 refuses an unknown Chain ID without asking any chain", u.r.error === "unsupported_chain" && u.chainIds.length === 0, u);
  const kept = (await e2.HEALTH_DB.prepare("SELECT COUNT(*) AS n FROM siwe_nonces").first()).n;
  check(16, "an unknown Chain ID is refused before the nonce is spent", kept === 1, kept);
  erc1271 = { result: "0x", chainIds: [] };
}

async function c17() {
  const s = await siweLogin(0xa1);
  await setPro(s.res.json.user.id);
  // Login nonce on the link endpoint.
  const loginNonce = (await call("GET", "/api/auth/nonce")).json.nonce;
  const l1 = await walletLink(s.cookie, 0xa2, { nonce: loginNonce });
  check(17, "a login nonce cannot be used for wallet-link (unknown_or_expired_nonce)", l1.res.status === 401 && l1.res.json?.error === "unknown_or_expired_nonce", l1.res.json);
  // Link nonce on the login endpoint.
  const ln = (await linkNonce(s.cookie)).json.nonce;
  const m = siwe({ address: addrFor(0xa3), nonce: ln, statement: LINK_STMT });
  const l2 = await call("POST", "/api/auth/verify", { body: { message: m, signature: personalSign(m, 0xa3) } });
  check(17, "a link nonce cannot be used to sign in", l2.status === 401 && l2.json?.error === "unknown_or_expired_nonce" && !sessionSetCookie(l2), l2.json);
  const row = await db.prepare("SELECT link_session_id FROM siwe_nonces WHERE nonce=?").bind(ln).first();
  check(17, "the link nonce stays bound to its session (siwe_nonces.link_session_id) and unconsumed after the login attempt",
    row?.link_session_id === sessionIdOf(s.cookie), row);
  const l3 = await walletLink(s.cookie, 0xa4, { statement: LOGIN_STMT });
  check(17, "wallet-link requires the link statement (link_statement_required)", l3.res.status === 401 && l3.res.json?.error === "link_statement_required", l3.res.json);
}

async function c18() {
  const pm = readFileSync("worker/lib/portfolio-membership.js", "utf8");
  const hasVersion = /expected_version/.test(pm) && /version/.test(pm);
  const proofSrc = ["worker/lib/auth.js", "worker/handlers/wallets.js", "worker/handlers/auth-siwe.js"].map((f) => readFileSync(f, "utf8")).join("\n");
  const referenced = /portfolio-membership|membership|expected_version|book_version/i.test(proofSrc);
  const parsedKeys = Object.keys((await import("../worker/lib/auth.js")).parseSiweMessage(siwe({ address: addrFor(1), nonce: "n".repeat(16) })) || {});
  if (hasVersion && !referenced) {
    gap(18, `wallet proofs do not bind a portfolio membership revision (book.version exists in portfolio-membership.js; SIWE fields: ${parsedKeys.join(",")})`,
      "worker/lib/portfolio-membership.js:67 applyChange(expected_version) is not referenced by worker/lib/auth.js verifySiwe or worker/handlers/wallets.js handleWalletLink; owned by #844/#745");
  } else {
    check(18, "wallet proof references a membership revision", referenced, { hasVersion, referenced });
  }
}

async function c19() {
  const n = 0xb1;
  const nr = await call("GET", "/api/auth/nonce");
  const m = siwe({ address: addrFor(n), nonce: nr.json.nonce });
  const sig = personalSign(m, n);
  const r1 = await call("POST", "/api/auth/verify", { body: { message: m, signature: sig } });
  const r2 = await call("POST", "/api/auth/verify", { body: { message: m, signature: sig } });
  check(19, "replayed SIWE login (same message+signature) is refused", r1.status === 200 && r2.status === 401 && !sessionSetCookie(r2), { r2: r2.json });
  // Malleated copy (high-s, flipped v) of a fresh signature.
  const nr2 = await call("GET", "/api/auth/nonce");
  const m2 = siwe({ address: addrFor(n), nonce: nr2.json.nonce });
  const sig2 = personalSign(m2, n);
  const r3 = await call("POST", "/api/auth/verify", { body: { message: m2, signature: sig2 } });
  const N = secp256k1.CURVE.n;
  const sHex = sig2.slice(66, 130); const v = parseInt(sig2.slice(130), 16);
  const mall = sig2.slice(0, 66) + (N - BigInt("0x" + sHex)).toString(16).padStart(64, "0") + (v === 27 ? "1c" : "1b");
  const r4 = await call("POST", "/api/auth/verify", { body: { message: m2, signature: mall } });
  check(19, "a malleated (high-s) copy of a used signature is refused", r3.status === 200 && r4.status === 401, r4.json);

  const before = (await counts()).sessions;
  const nr3 = await call("GET", "/api/auth/nonce");
  const m3 = siwe({ address: addrFor(n), nonce: nr3.json.nonce });
  const sig3 = personalSign(m3, n);
  const both = await Promise.all([1, 2, 3].map(() => call("POST", "/api/auth/verify", { body: { message: m3, signature: sig3 } })));
  check(19, "concurrent triple-submit of one SIWE proof yields exactly one session",
    both.filter((r) => r.status === 200).length === 1 && (await counts()).sessions === before + 1, both.map((r) => r.status));

  const owner = await siweLogin(0xb2);
  await setPro(owner.res.json.user.id);
  const lk = await walletLink(owner.cookie, 0xb3);
  const replay = await call("POST", "/api/wallets/link", { cookie: owner.cookie, body: { message: lk.msg, signature: lk.sig } });
  check(19, "replayed wallet-link proof is refused (nonce consumed), not silently re-accepted", lk.res.json?.success && replay.status === 401 && replay.json?.error === "unknown_or_expired_nonce", replay.json);
  const ln = (await linkNonce(owner.cookie)).json.nonce;
  const lm = siwe({ address: addrFor(0xb4), nonce: ln, statement: LINK_STMT });
  const ls = personalSign(lm, 0xb4);
  const pairRes = await Promise.all([1, 2].map(() => call("POST", "/api/wallets/link", { cookie: owner.cookie, body: { message: lm, signature: ls } })));
  const rows = (await db.prepare("SELECT COUNT(*) AS n FROM wallet_connections WHERE wallet_address=?").bind(addrFor(0xb4)).first()).n;
  check(19, "concurrent double-submit of one wallet-link proof: one success, one refusal, one row",
    pairRes.filter((r) => r.json?.success).length === 1 && rows === 1, pairRes.map((r) => r.json));
}

async function c48(c14out) {
  // Login failure bodies.
  const nr = await call("GET", "/api/auth/nonce");
  const m = siwe({ address: addrFor(0xc1), nonce: nr.json.nonce });
  const bodies = [
    ["SIWE bad signature", await call("POST", "/api/auth/verify", { body: { message: m, signature: personalSign(m, 0xc2) } })],
    ["SIWE malformed", await call("POST", "/api/auth/verify", { body: { message: "nope", signature: "0x00" } })],
    ["SIWE invalid json", await call("POST", "/api/auth/verify", { body: undefined, headers: { "content-type": "application/json" } })],
    ["/me no cookie", await me(null)],
    ["/me forged cookie", await me("ds_session=AAAA.deadbeef")],
    ["admin as ordinary user", await call("GET", "/api/admin/users", { cookie: (await siweLogin(0xc3)).cookie })],
    ["email wrong code", await emailVerify({ challenge_id: "00000000-0000-4000-8000-000000000000" }, undefined, "12345678")],
    ["email invalid", await call("POST", "/api/auth/email/start", { body: { email: "not-an-email" } })],
  ];
  const leaky = bodies.map(([l, r]) => [l, leaks(r.text)]).filter(([, w]) => w.length);
  check(48, "auth refusal bodies (SIWE, session, admin, email) carry codes only: no stack/SQL/secret/internal host", leaky.length === 0, leaky);

  // Google failures collapse to one opaque redirect.
  const f1 = await googleStart(null);
  const g1 = await googleCallback(f1, { error: "access_denied" });
  const f2 = await googleStart(null);
  const g2 = await googleCallback(f2, { code: googleCode(f2, { sub: "x48", claims: { aud: "other" } }) });
  check(48, "Google failures (cancel, bad claims) are indistinguishable: same auth_error=google, empty body",
    g1.location === g2.location && g1.text === "" && g2.text === "", [g1.location, g2.location]);

  // Account enumeration on email sign-in.
  await emailLogin("exists-48@example.com");
  const ex = await call("POST", "/api/auth/email/start", { body: { email: "exists-48@example.com" } });
  const nx = await call("POST", "/api/auth/email/start", { body: { email: "nobody-48@example.com" } });
  const shape = (r) => [r.status, Object.keys(r.json || {}).sort().join(",")].join("|");
  check(48, "email start answers identically for an existing and an unknown mailbox (no account enumeration)", shape(ex) === shape(nx), [shape(ex), shape(nx)]);
  const ev1 = await emailVerify({ challenge_id: ex.json.challenge_id }, undefined, "00000009");
  const ev2 = await emailVerify({ challenge_id: nx.json.challenge_id }, undefined, "00000009");
  check(48, "email verify failure is identical for existing and unknown mailboxes", ev1.status === ev2.status && ev1.text === ev2.text, [ev1.text, ev2.text]);
  const n1 = await call("GET", "/api/auth/nonce?address=" + addrFor(0xc1));
  const n2 = await call("GET", "/api/auth/nonce?address=" + addrFor(0xcf));
  check(48, "SIWE nonce answers identically for a known and an unknown wallet", n1.status === n2.status && shape(n1) === shape(n2), [shape(n1), shape(n2)]);

  // Error paths when storage fails.
  const dbDown = leaks(c14out.meDown.text), missing = leaks(c14out.meMissing.text), vDown = leaks(c14out.vDown.text);
  const pre = await siweLogin(0xc4);
  const vMissing = await (async () => {
    const nrB = await call("GET", "/api/auth/nonce", { e: c14out.broken });
    const mb = siwe({ address: addrFor(0xc5), nonce: nrB.json.nonce });
    return call("POST", "/api/auth/verify", { body: { message: mb, signature: personalSign(mb, 0xc5) }, e: c14out.broken });
  })();
  const out = { "me/D1 down": [c14out.meDown.status, c14out.meDown.text.slice(0, 120), dbDown],
    "me/missing sessions table": [c14out.meMissing.status, c14out.meMissing.text.slice(0, 120), missing],
    "verify/D1 down": [c14out.vDown.status, c14out.vDown.text.slice(0, 120), vDown],
    "verify/missing sessions table": [vMissing.status, vMissing.text.slice(0, 120), leaks(vMissing.text)] };
  const bad = Object.entries(out).filter(([, [, , w]]) => w.length);
  check(48, "auth responses when storage fails do not echo database error text", bad.length === 0,
    bad.map(([k, [s, t]]) => `${k} → ${s} ${t}`).join(" | ") + "  (worker/index.js:2329 top-level catch returns \"Internal error: \" + e.message)");
  void pre;
}

// ================================================================ run
try {
  await c4();
  await c5();
  await c6();
  await c7();
  await c8();
  await c9();
  await c10_11();
  await c12();
  await c13();
  const c14out = await c14();
  await c15();
  await c16();
  await c17();
  await c18();
  await c19();
  await c48(c14out);
} catch (e) {
  failed++;
  console.log("FAIL  [harness] probe error  → " + (e && e.stack || e));
} finally {
  globalThis.fetch = originalFetch;
}
const offline = fetchLog.every((u) => /^https:\/\/(oauth2\.googleapis\.com|www\.googleapis\.com|gmail\.googleapis\.com|api\.etherscan\.io)\//.test(u));
if (!offline) { failed++; console.log("FAIL  [harness] unexpected outbound URL  → " + fetchLog.join(", ")); }
console.log(`\n${passed} passed, ${failed} failed, ${gaps} gaps`);
suiteResult(passed, failed);
