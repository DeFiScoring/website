// Google sign-in end to end in a real browser over HTTPS (#566).
//
// The real Worker runs in workerd (scripts/workerd-harness.mjs) with migrated
// local D1 and the built site. A local HTTPS listener with a throwaway
// self-signed certificate forwards every request to it unchanged, Set-Cookie
// included, and Chromium (its own cookie jar) resolves only the app host, to
// that listener. Requests to the app origin are never intercepted or answered
// by the test.
//
// Only Google is stubbed:
//   consent page   accounts.google.com, on the local HTTPS listener. Chromium
//                  reaches it by the Worker's 303, and Playwright 1.65 does not
//                  hand a redirect hop to context.route (it continues the hop).
//                  The listener redirects back with a code, or error=access_denied.
//   token, keys    oauth2.googleapis.com/token, www.googleapis.com/oauth2/v3/certs,
//                  through the harness's outbound hook: a locally generated RSA
//                  key signs the id_token; the PKCE verifier is checked against
//                  the challenge seen at consent
//   Gmail send     gmail.googleapis.com (and its service-account token grant),
//                  so the linking case can first sign in by email, the code
//                  being read from the stubbed send
// Every other outbound request is refused by the harness (it fails closed), so
// no connection leaves the machine; a refused Google host fails the run.
//
// Fixture identities only (example.test). No real credential, mailbox or
// account; no connection leaves the machine.
//
//   npm run build && node test/google-signin-e2e.cjs        (dist/; CI: the browser job's _site/)
//   node test/google-signin-e2e.cjs --site <dir>             (any other build)
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const https = require("node:https");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { chromium } = require("playwright");
const BH = require("./browser-harness.cjs");

const ROOT = path.resolve(__dirname, "..");
const args = process.argv.slice(2);
// --site, else SITE_DIR, else dist/ (npm run build) or _site/: test/lib/site-dir.cjs.
const SITE = require("./lib/site-dir.cjs").siteDir({ explicit: args.includes("--site") ? args[args.indexOf("--site") + 1] : undefined });
const APP = "https://defiscoring.test";            // the harness dispatches on this origin
const CLIENT_ID = "fixture-client.apps.example.test";
const CONSENT = "https://accounts.google.com/o/oauth2/v2/auth";

let passed = 0, failed = 0;
function ok(name, cond, detail) {
  if (cond) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}${detail === undefined ? "" : `  (${JSON.stringify(detail)})`}`); }
  return !!cond;
}

// ---- the Google stub ---------------------------------------------------------------------
const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "fixture-key", alg: "RS256", use: "sig" };
const saKey = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" });
const b64 = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
const google = {
  consent: [],           // every consent-page visit: { params }
  exchanges: [],         // authorization_code token requests
  pkceOk: [],            // verifier matched the challenge, per exchange
  mails: [],             // decoded Gmail sends
  refused: [],           // any other outbound request
  subject: "fixture-subject-1",
  email: "first@example.test",
};
function idToken(nonce) {
  const now = Math.floor(Date.now() / 1000);
  const payload = b64({ alg: "RS256", kid: jwk.kid }) + "." + b64({
    iss: "https://accounts.google.com", aud: CLIENT_ID, azp: CLIENT_ID, exp: now + 3600, iat: now,
    sub: google.subject, nonce, email: google.email, email_verified: true,
  });
  return payload + "." + crypto.sign("RSA-SHA256", Buffer.from(payload), privateKey).toString("base64url");
}
async function outbound(req) {
  const url = new URL(req.url);
  if (req.url === "https://www.googleapis.com/oauth2/v3/certs") return Response.json({ keys: [jwk] });
  if (req.url === "https://oauth2.googleapis.com/token") {
    const body = new URLSearchParams(await req.text());
    if (body.get("grant_type") === "urn:ietf:params:oauth:grant-type:jwt-bearer") return Response.json({ access_token: "fixture-gmail-access", expires_in: 3600 });
    if (body.get("grant_type") !== "authorization_code") return new Response("unexpected grant", { status: 400 });
    const seen = google.consent[google.consent.length - 1];
    google.exchanges.push(Date.now());
    const challenge = crypto.createHash("sha256").update(body.get("code_verifier") || "").digest("base64url");
    google.pkceOk.push(!!seen && challenge === seen.params.code_challenge && body.get("code") === "fixture-code" && body.get("redirect_uri") === APP + "/api/auth/google/callback");
    return Response.json({ id_token: idToken(seen && seen.params.nonce) });
  }
  if (url.hostname === "gmail.googleapis.com" && req.method === "POST") {
    const { raw } = await req.json();
    google.mails.push(Buffer.from(raw, "base64url").toString("utf8"));
    return Response.json({ id: "fixture-message" });
  }
  google.refused.push(req.url);
  return new Response("refused by test: no outbound traffic", { status: 503 });
}

// ---- local HTTPS in front of workerd --------------------------------------------------------
function certificate(dir) {
  const key = path.join(dir, "key.pem"), cert = path.join(dir, "cert.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "1",
    "-subj", "/CN=defiscoring.test", "-addext", "subjectAltName=DNS:defiscoring.test,DNS:accounts.google.com"], { stdio: "ignore" });
  return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
}
let dropSessionCookie = false;   // the "browser does not keep the cookie" case
let consentMode = "allow";      // the denial case answers the consent page with access_denied
function listen(rt, tls) {
  const server = https.createServer(tls, async (req, res) => {
    try {
      const host = String(req.headers.host || "").replace(/:\d+$/, "");
      if (host === "accounts.google.com") {
        const u = new URL(req.url, CONSENT);
        if (u.pathname !== "/o/oauth2/v2/auth") { res.writeHead(404); res.end("not the consent page"); return; }
        const params = Object.fromEntries(u.searchParams);
        google.consent.push({ params });
        const back = new URL(params.redirect_uri);
        back.searchParams.set("state", params.state);
        if (consentMode === "deny") back.searchParams.set("error", "access_denied");
        else back.searchParams.set("code", "fixture-code");
        res.writeHead(303, { location: back.href, "cache-control": "no-store" });
        res.end();
        return;
      }
      const chunks = []; for await (const c of req) chunks.push(c);
      const headers = { ...req.headers }; delete headers.host;
      const r = await rt.fetch(req.url, { method: req.method, headers, body: ["GET", "HEAD"].includes(req.method) ? undefined : Buffer.concat(chunks), redirect: "manual" });
      const out = {};
      r.headers.forEach((v, k) => { if (k !== "set-cookie" && k !== "content-encoding" && k !== "content-length" && k !== "transfer-encoding") out[k] = v; });
      let cookies = r.headers.getSetCookie();
      if (dropSessionCookie) cookies = cookies.filter((c) => !c.startsWith("ds_session="));
      if (cookies.length) out["set-cookie"] = cookies;
      const body = Buffer.from(await r.arrayBuffer());
      res.writeHead(r.status, out); res.end(req.method === "HEAD" ? undefined : body);
    } catch (e) { res.writeHead(502); res.end(String(e && e.message)); }
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

// ---- browser helpers --------------------------------------------------------------------------
async function newContext(browser) {
  consentMode = "allow";
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  await context.addInitScript(() => {
    try { localStorage.setItem("defi_onboarding_state", JSON.stringify({ status: "skipped", step: 1 })); } catch (_) {}
  });
  return context;
}
function documentChain(page) {
  const chain = [];
  page.on("response", (r) => {
    const q = r.request();
    if (q.isNavigationRequest() && r.frame() === page.mainFrame()) {
      const u = new URL(r.url());
      chain.push(`${r.status()} ${u.origin === APP ? u.pathname : u.origin + u.pathname}`);
    }
  });
  return chain;
}
const me = (page) => page.evaluate(async () => (await fetch("/api/auth/me", { credentials: "include", cache: "no-store" })).status);
const meUser = (page) => page.evaluate(async () => { const r = await fetch("/api/auth/me", { credentials: "include", cache: "no-store" }); return r.ok ? (await r.json()).user.id : null; });
const jar = async (context) => (await context.cookies(APP)).reduce((m, c) => (m[c.name] = c, m), {});
async function clickGoogle(page) {
  await page.waitForSelector("#account-google:not([disabled])", { timeout: 15_000 });
  await page.click("#account-google");
}
const settle = (page, ms = 1500) => page.waitForTimeout(ms);

// ---- the cases ---------------------------------------------------------------------------
async function success(browser) {
  console.log("\nsuccess, return to next=, reload");
  const context = await newContext(browser);
  const page = await context.newPage();
  const chain = documentChain(page);
  const before = google.exchanges.length;
  await page.goto(APP + "/account/?next=/dashboard/settings/");
  chain.length = 0;
  await clickGoogle(page);
  await page.waitForURL((u) => u.pathname === "/dashboard/settings/", { timeout: 20_000 }).catch(() => {});
  await settle(page);
  const c = await jar(context);
  const s = c.ds_session;
  ok("the browser holds ds_session: HttpOnly, Secure, SameSite=Lax, Path=/", s && s.httpOnly && s.secure && s.sameSite === "Lax" && s.path === "/", s && { httpOnly: s.httpOnly, secure: s.secure, sameSite: s.sameSite, path: s.path });
  ok("the one-time flow cookie is cleared", !c["__Host-ds_google_flow"], Object.keys(c));
  ok("/api/auth/me is 200 with the jar's cookie", (await me(page)) === 200);
  ok("next=/dashboard/settings/: the browser lands there", new URL(page.url()).pathname === "/dashboard/settings/", page.url());
  const want = ["303 /api/auth/google/start", `303 ${CONSENT}`, "303 /api/auth/google/callback", "200 /account/", "200 /dashboard/settings/"];
  ok("document chain: start → provider → callback → /account/ → destination, one client-side hop", JSON.stringify(chain) === JSON.stringify(want), chain);
  ok("exactly one token exchange, with the PKCE verifier matching the consent challenge", google.exchanges.length - before === 1 && google.pkceOk[google.pkceOk.length - 1] === true, { exchanges: google.exchanges.length - before, pkce: google.pkceOk });
  await page.reload();
  await settle(page, 500);
  ok("reload on the dashboard keeps the session (/api/auth/me 200)", (await me(page)) === 200);
  await context.close();
}

async function destinations(browser) {
  console.log("\nreturn destinations");
  for (const [label, next, want] of [["no next=", null, "/dashboard/"], ["external next=", "https://external.example/", "/dashboard/"], ["protocol-relative next=", "//external.example/x", "/dashboard/"]]) {
    google.subject = "fixture-subject-1";
    const context = await newContext(browser);
    const page = await context.newPage();
    await page.goto(APP + "/account/" + (next ? "?next=" + encodeURIComponent(next) : ""));
    await clickGoogle(page);
    await page.waitForURL((u) => u.origin === APP && u.pathname !== "/account/" && !u.pathname.startsWith("/api/"), { timeout: 20_000 }).catch(() => {});
    await settle(page, 800);
    const u = new URL(page.url());
    ok(`${label}: lands on ${want}${next ? ", the external target is ignored" : ""}`, u.origin === APP && u.pathname === want, page.url());
    await context.close();
  }
}

async function linkingAndLogout(browser) {
  console.log("\nlinking (signed in by email first), then logout");
  google.subject = "fixture-subject-link";
  google.email = "link@example.test";
  const context = await newContext(browser);
  const page = await context.newPage();
  await page.goto(APP + "/account/");
  await page.waitForSelector("#account-email-start:not([disabled])", { timeout: 15_000 });
  const mailsBefore = google.mails.length;
  await page.fill("#account-email", "link@example.test");
  // Click the submit control. A click on the form hits its center, which is the
  // address field when the button wraps onto the next line.
  await page.locator("#account-email-start button[type=submit]").click();
  const deadline = Date.now() + 15_000;
  while (google.mails.length === mailsBefore && Date.now() < deadline) await page.waitForTimeout(100);
  const mail = google.mails[google.mails.length - 1] || "";
  const code = (/Enter (\d{8}) /.exec(mail) || [])[1];
  ok("email sign-in: the code arrives through the stubbed Gmail send only", !!code && /To: link@example\.test/.test(mail), code ? mail.slice(0, 120) : await page.locator("#account-error, #account-status").allTextContents());
  await page.waitForSelector("#account-code:not([hidden])", { timeout: 10_000 }).catch(() => {});
  await page.fill("#account-code", code || "00000000");
  await page.locator("#account-email-verify button[type=submit]").click();
  await page.waitForFunction(() => /signed in/i.test(document.getElementById("account-status").textContent), null, { timeout: 15_000 }).catch(() => {});
  const userBefore = await meUser(page);
  ok("signed in by email (another method) before linking", !!userBefore, userBefore);

  const chain = documentChain(page);
  const before = google.exchanges.length;
  await clickGoogle(page);
  await page.waitForURL((u) => u.pathname === "/account/" && !u.search, { timeout: 20_000 }).catch(() => {});
  await page.waitForFunction(() => /google/i.test(document.getElementById("account-linked").textContent), null, { timeout: 15_000 }).catch(() => {});
  await settle(page);
  const consent = google.consent[google.consent.length - 1].params;
  ok("linking asks Google to choose an account (prompt=select_account)", consent.prompt === "select_account", consent.prompt);
  ok("after linking the browser stays on /account/", new URL(page.url()).pathname === "/account/" && chain[chain.length - 1] === "200 /account/", chain);
  ok("same user id before and after linking", (await meUser(page)) === userBefore);
  ok("the account page lists Google as a linked method", /google/i.test(await page.textContent("#account-linked")), await page.textContent("#account-linked"));
  ok("linking made exactly one token exchange", google.exchanges.length - before === 1);

  await page.click("#account-signout");
  await page.waitForFunction(() => /sign in to your account/i.test(document.getElementById("account-title").textContent), null, { timeout: 15_000 }).catch(() => {});
  await settle(page, 500);
  ok("logout: /api/auth/me is 401", (await me(page)) === 401);
  ok("logout: ds_session is gone from the jar", !(await jar(context)).ds_session, Object.keys(await jar(context)));
  google.subject = "fixture-subject-1"; google.email = "first@example.test";
  await context.close();
}

async function denial(browser) {
  console.log("\ndenial at the provider");
  const context = await newContext(browser);
  consentMode = "deny";
  const page = await context.newPage();
  const chain = documentChain(page);
  const before = google.exchanges.length;
  await page.goto(APP + "/account/?next=/dashboard/settings/");
  chain.length = 0;
  await clickGoogle(page);
  await page.waitForURL((u) => u.pathname === "/account/", { timeout: 20_000 }).catch(() => {});
  await page.waitForFunction(() => document.getElementById("account-error").textContent.trim().length > 0, null, { timeout: 15_000 }).catch(() => {});
  const settled = chain.length;
  await settle(page, 2000);
  ok("denial: the browser ends on /account/ with the failure message", new URL(page.url()).pathname === "/account/" && /did not finish/i.test(await page.textContent("#account-error")), { url: page.url(), error: await page.textContent("#account-error") });
  ok("denial: no session cookie", !(await jar(context)).ds_session);
  ok("denial: no token exchange", google.exchanges.length === before, google.exchanges.length - before);
  ok("denial: no further navigation after landing", chain.length === settled && chain[chain.length - 1] === "200 /account/", chain);
  await context.close();
}

async function unconfirmed(browser) {
  console.log("\nunconfirmed session (the browser does not keep the cookie)");
  const context = await newContext(browser);
  const page = await context.newPage();
  const chain = documentChain(page);
  await page.goto(APP + "/account/?next=/dashboard/settings/");
  chain.length = 0;
  dropSessionCookie = true;
  try {
    await clickGoogle(page);
    await page.waitForURL((u) => u.pathname === "/account/", { timeout: 20_000 }).catch(() => {});
    await page.waitForFunction(() => document.getElementById("account-error").textContent.trim().length > 0, null, { timeout: 15_000 }).catch(() => {});
    const settled = chain.length;
    await settle(page, 2000);
    ok("unconfirmed: the page says the returned session could not be confirmed", /returned session could not be confirmed/i.test(await page.textContent("#account-error")), await page.textContent("#account-error"));
    ok("unconfirmed: no redirect loop (no navigation after landing on /account/)", chain.length === settled && chain.filter((x) => x.endsWith("/api/auth/google/start")).length === 1, chain);
    ok("unconfirmed: no session cookie", !(await jar(context)).ds_session);
  } finally { dropSessionCookie = false; }
  await context.close();
}

// ---- main ----------------------------------------------------------------------------------------
async function main() {
  if (!fs.existsSync(path.join(SITE, "account", "index.html"))) {
    console.error(`No ${SITE}/account/index.html — build the site first: npm run build (or --site <dir>)`);
    return 1;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "google-e2e-"));
  const H = await import(path.join(ROOT, "scripts/workerd-harness.mjs"));
  // scripts/build-site.mjs puts the Pages router bundle at dist/_worker.js, which
  // wrangler refuses to serve as an asset: serve a copy of the site without it.
  let site = SITE;
  if (fs.existsSync(path.join(SITE, "_worker.js"))) {
    site = path.join(tmp, "site");
    fs.cpSync(SITE, site, { recursive: true, filter: (f) => f !== path.join(SITE, "_worker.js") });
  }
  const wd = H.workdir({ siteDir: site });
  const rt = await H.start(wd, {
    bundleFile: H.bundle(wd).file, outbound,
    vars: {
      ACCOUNT_APP_ORIGIN: APP, ACCOUNT_API_ORIGIN: APP, SESSION_HMAC_KEY: "fixture-session-key-" + crypto.randomBytes(8).toString("hex"),
      AUTH_GOOGLE_ENABLED: "true", GOOGLE_CLIENT_ID: CLIENT_ID, GOOGLE_CLIENT_SECRET: "fixture-client-secret",
      AUTH_EMAIL_ENABLED: "true", GOOGLE_SA_EMAIL: "sender@fixture.example.test", GOOGLE_SA_PRIVATE_KEY: saKey, GMAIL_SENDER: "noreply@example.test",
    },
  });
  let browser, server;
  try {
    const m = await H.applyMigrations(await rt.d1(), H.migrationFiles());
    if (m.failedAt) throw new Error(`migration ${m.failedAt} failed in workerd D1: ${m.error}`);
    server = await listen(rt, certificate(tmp));
    const port = server.address().port;
    browser = await chromium.launch({
      ...BH.chromiumLaunchOptions(),
      args: ["--no-proxy-server", `--host-resolver-rules=MAP defiscoring.test 127.0.0.1:${port}, MAP accounts.google.com 127.0.0.1:${port}, MAP * ~NOTFOUND`],
    });
    console.log(`workerd + HTTPS on 127.0.0.1:${port} as ${APP}; ${m.applied.length} migrations`);
    await success(browser);
    await destinations(browser);
    await linkingAndLogout(browser);
    await denial(browser);
    await unconfirmed(browser);
    // The dashboard pages also ask the Worker for chain data; the harness refuses
    // those too (no network), so the only question is that Google itself was
    // never reached anywhere but through the stub.
    const refusedHosts = [...new Set(google.refused.map((u) => new URL(u).hostname))];
    ok("every Google call went through the stub; nothing reached the network", !refusedHosts.some((h) => /google/.test(h)), refusedHosts);
    if (refusedHosts.length) console.log(`  note  refused (not Google, no network): ${refusedHosts.join(", ")}`);
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (server) server.close();
    await rt.dispose().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`\ngoogle-signin-e2e: ${passed}/${passed + failed} passed; token exchanges ${google.exchanges.length}; outbound refused ${google.refused.length}`);
  return failed ? 1 : 0;
}
main().then((code) => process.exit(code), (e) => {
  console.error(`google-signin-e2e: stopped before the summary (${passed} passed, ${failed} failed so far): ${e && e.stack || e}`);
  process.exit(1);
});
