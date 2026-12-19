// A signed-in browser session on the real Worker over local HTTPS (#566, #565).
//
// Email and Google sign-in need HTTPS origins (authOrigins in
// worker/handlers/account-session.js), so a browser suite that needs a real
// session cannot use plain http://127.0.0.1. This module is the setup from
// test/google-signin-e2e.cjs, shared:
//
//   googleStub()            the only stubbed party: Google's consent page (on
//                           the HTTPS listener), token and keys endpoints and
//                           the Gmail send API (through the workerd harness's
//                           outbound hook). Everything else outbound is refused
//                           and recorded.
//   startHttpsOrigin(rt)    a local HTTPS listener with a throwaway certificate
//                           in front of a running workerd harness. It forwards
//                           app requests unchanged (Set-Cookie included) and
//                           answers accounts.google.com itself, by Host.
//                           → { origin, port, launchArgs, launchOptions(), close }
//   startSignInWorker()     workerd (scripts/workerd-harness.mjs) with migrated
//                           D1, the built site and fixture provider settings,
//                           plus the listener: everything in one call.
//   newContext(browser)     a context that accepts the throwaway certificate.
//   signIn(context, origin, { method: "email" | "google" })
//                           drives /account/ and leaves ds_session in the
//                           context's jar. → { page, userId, code?, mail? }
//
// Browser: launch with launchOptions(). It maps the app host and
// accounts.google.com to the listener, refuses every other host, and drops
// the *_proxy variables from the browser's environment: chrome-headless-shell
// (Playwright's default in CI) honours them even with --no-proxy-server.
//
// Fixture identities only (example.test); no connection leaves the machine.
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const https = require("node:https");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");
const BH = require("../browser-harness.cjs");

const ROOT = path.resolve(__dirname, "..", "..");
const APP = "https://defiscoring.test";
const CLIENT_ID = "fixture-client.apps.example.test";
const CONSENT = "https://accounts.google.com/o/oauth2/v2/auth";

// ---- the Google stub ------------------------------------------------------------
function googleStub({ app = APP, clientId = CLIENT_ID } = {}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "fixture-key", alg: "RS256", use: "sig" };
  const saKey = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" });
  const b64 = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const stub = {
    app, clientId,
    consent: [],           // every consent-page visit: { params }
    exchanges: [],         // authorization_code token requests
    pkceOk: [],            // verifier matched the challenge, per exchange
    mails: [],             // decoded Gmail sends
    refused: [],           // any other outbound request
    subject: "fixture-subject-1",
    email: "first@example.test",
    consentMode: "allow",  // "deny" answers the consent page with access_denied
  };
  function idToken(nonce) {
    const now = Math.floor(Date.now() / 1000);
    const payload = b64({ alg: "RS256", kid: jwk.kid }) + "." + b64({
      iss: "https://accounts.google.com", aud: clientId, azp: clientId, exp: now + 3600, iat: now,
      sub: stub.subject, nonce, email: stub.email, email_verified: true,
    });
    return payload + "." + crypto.sign("RSA-SHA256", Buffer.from(payload), privateKey).toString("base64url");
  }
  // The workerd harness's outbound hook: the Worker's own fetches.
  stub.outbound = async (req) => {
    const url = new URL(req.url);
    if (req.url === "https://www.googleapis.com/oauth2/v3/certs") return Response.json({ keys: [jwk] });
    if (req.url === "https://oauth2.googleapis.com/token") {
      const body = new URLSearchParams(await req.text());
      if (body.get("grant_type") === "urn:ietf:params:oauth:grant-type:jwt-bearer") return Response.json({ access_token: "fixture-gmail-access", expires_in: 3600 });
      if (body.get("grant_type") !== "authorization_code") return new Response("unexpected grant", { status: 400 });
      const seen = stub.consent[stub.consent.length - 1];
      stub.exchanges.push(Date.now());
      const challenge = crypto.createHash("sha256").update(body.get("code_verifier") || "").digest("base64url");
      stub.pkceOk.push(!!seen && challenge === seen.params.code_challenge && body.get("code") === "fixture-code" && body.get("redirect_uri") === app + "/api/auth/google/callback");
      return Response.json({ id_token: idToken(seen && seen.params.nonce) });
    }
    if (url.hostname === "gmail.googleapis.com" && req.method === "POST") {
      const { raw } = await req.json();
      stub.mails.push(Buffer.from(raw, "base64url").toString("utf8"));
      return Response.json({ id: "fixture-message" });
    }
    stub.refused.push(req.url);
    return new Response("refused by test: no outbound traffic", { status: 503 });
  };
  // The consent page, as the browser reaches it by the Worker's 303. Playwright
  // continues a redirect hop without handing it to context.route, so the page
  // has to be on the network, here on the HTTPS listener.
  stub.consentPage = (req, res) => {
    const u = new URL(req.url, CONSENT);
    if (u.pathname !== "/o/oauth2/v2/auth") { res.writeHead(404); res.end("not the consent page"); return; }
    const params = Object.fromEntries(u.searchParams);
    stub.consent.push({ params });
    const back = new URL(params.redirect_uri);
    back.searchParams.set("state", params.state);
    if (stub.consentMode === "deny") back.searchParams.set("error", "access_denied");
    else back.searchParams.set("code", "fixture-code");
    res.writeHead(303, { location: back.href, "cache-control": "no-store" });
    res.end();
  };
  // Worker settings that turn on Google and email sign-in against this stub.
  stub.vars = () => ({
    ACCOUNT_APP_ORIGIN: app, ACCOUNT_API_ORIGIN: app, SESSION_HMAC_KEY: "fixture-session-key-" + crypto.randomBytes(8).toString("hex"),
    AUTH_GOOGLE_ENABLED: "true", GOOGLE_CLIENT_ID: clientId, GOOGLE_CLIENT_SECRET: "fixture-client-secret",
    AUTH_EMAIL_ENABLED: "true", GOOGLE_SA_EMAIL: "sender@fixture.example.test", GOOGLE_SA_PRIVATE_KEY: saKey, GMAIL_SENDER: "noreply@example.test",
  });
  return stub;
}

// ---- local HTTPS in front of workerd ---------------------------------------------
function certificate(dir, hosts) {
  const key = path.join(dir, "key.pem"), cert = path.join(dir, "cert.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "1",
    "-subj", `/CN=${hosts[0]}`, "-addext", "subjectAltName=" + hosts.map((h) => "DNS:" + h).join(",")], { stdio: "ignore" });
  return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
}

const stubs = new Map();   // origin → the stub its listener answers for

/**
 * startHttpsOrigin(rt, { origin, stub, filterCookies }) → { origin, port, launchArgs, launchOptions, close }
 *   rt             a started workerd harness (scripts/workerd-harness.mjs)
 *   stub           googleStub(); its consent page is answered on this listener
 *   filterCookies  optional (setCookies[]) → setCookies[], applied to every
 *                  response the browser sees (e.g. to drop ds_session)
 */
async function startHttpsOrigin(rt, { origin = APP, stub = null, filterCookies = null } = {}) {
  const appHost = new URL(origin).hostname;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "https-session-"));
  const tls = certificate(dir, [appHost, "accounts.google.com"]);
  const server = https.createServer(tls, async (req, res) => {
    try {
      const host = String(req.headers.host || "").replace(/:\d+$/, "");
      if (host === "accounts.google.com") {
        if (stub) return stub.consentPage(req, res);
        res.writeHead(503); res.end("no Google stub"); return;
      }
      const chunks = []; for await (const c of req) chunks.push(c);
      const headers = { ...req.headers }; delete headers.host;
      const r = await rt.fetch(req.url, { method: req.method, headers, body: ["GET", "HEAD"].includes(req.method) ? undefined : Buffer.concat(chunks), redirect: "manual" });
      const out = {};
      r.headers.forEach((v, k) => { if (k !== "set-cookie" && k !== "content-encoding" && k !== "content-length" && k !== "transfer-encoding") out[k] = v; });
      let cookies = r.headers.getSetCookie();
      if (filterCookies) cookies = filterCookies(cookies);
      if (cookies.length) out["set-cookie"] = cookies;
      const body = Buffer.from(await r.arrayBuffer());
      res.writeHead(r.status, out); res.end(req.method === "HEAD" ? undefined : body);
    } catch (e) { res.writeHead(502); res.end(String(e && e.message)); }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const launchArgs = ["--no-proxy-server", `--host-resolver-rules=MAP ${appHost} 127.0.0.1:${port}, MAP accounts.google.com 127.0.0.1:${port}, MAP * ~NOTFOUND`];
  if (stub) stubs.set(origin, stub);
  return {
    origin, port, launchArgs,
    launchOptions: (extra = {}) => launchOptions(launchArgs, extra),
    close: () => new Promise((resolve) => {
      stubs.delete(origin);
      server.close(() => { fs.rmSync(dir, { recursive: true, force: true }); resolve(); });
      server.closeAllConnections?.();
    }),
  };
}

// chromium.launch() options: the shared binary choice, the host mapping, and
// an environment without proxy variables.
function launchOptions(launchArgs, extra = {}) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/_proxy$/i.test(k)) delete env[k];
  return { ...BH.chromiumLaunchOptions(), ...extra, env, args: [...launchArgs, ...(extra.args || [])] };
}

async function newContext(browser, options = {}) {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, ...options });
  await context.addInitScript(() => {
    try { localStorage.setItem("defi_onboarding_state", JSON.stringify({ status: "skipped", step: 1 })); } catch (_) {}
  });
  return context;
}

const meUser = (page) => page.evaluate(async () => {
  const r = await fetch("/api/auth/me", { credentials: "include", cache: "no-store" });
  return r.ok ? (await r.json()).user.id : null;
});

/**
 * Sign in through /account/ and leave ds_session in the context's jar.
 *   method   "email": request a code, read it from the stubbed Gmail send, enter it
 *            "google": the Google button, through the stubbed consent page
 *   email    the address (email) or the id_token email (google); subject for google
 *   page     an existing page of the context to use (default: a new one)
 * → { page, userId, code, mail }; userId is null when sign-in did not finish.
 */
async function signIn(context, origin, { method = "email", stub = stubs.get(origin), email, subject, page } = {}) {
  if (!stub) throw new Error(`signIn: no Google stub registered for ${origin}`);
  page = page || await context.newPage();
  if (method === "email") {
    email = email || "session@example.test";
    await page.goto(origin + "/account/");
    await page.waitForSelector("#account-email-start:not([disabled])", { timeout: 15_000 });
    const before = stub.mails.length;
    await page.fill("#account-email", email);
    // The submit control, not the form: a click on the form lands on its
    // center, which is the address field once the button wraps.
    await page.locator("#account-email-start button[type=submit]").click();
    const deadline = Date.now() + 15_000;
    while (stub.mails.length === before && Date.now() < deadline) await page.waitForTimeout(100);
    const mail = stub.mails.length > before ? stub.mails[stub.mails.length - 1] : "";
    const code = (/Enter (\d{8}) /.exec(mail) || [])[1] || null;
    if (!code) return { page, userId: null, code, mail };
    await page.waitForSelector("#account-code:not([hidden])", { timeout: 10_000 }).catch(() => {});
    await page.fill("#account-code", code);
    await page.locator("#account-email-verify button[type=submit]").click();
    await page.waitForFunction(() => /signed in/i.test(document.getElementById("account-status").textContent), null, { timeout: 15_000 }).catch(() => {});
    return { page, userId: await meUser(page), code, mail };
  }
  if (method === "google") {
    if (subject) stub.subject = subject;
    if (email) stub.email = email;
    await page.goto(origin + "/account/");
    await page.waitForSelector("#account-google:not([disabled])", { timeout: 15_000 });
    await page.click("#account-google");
    await page.waitForURL((u) => u.origin === origin && u.pathname !== "/account/" && !u.pathname.startsWith("/api/"), { timeout: 20_000 }).catch(() => {});
    return { page, userId: await meUser(page) };
  }
  throw new Error(`signIn: unknown method ${method}`);
}

/**
 * Everything in one call: workerd with migrated D1 and the built site, the
 * Google stub, and the HTTPS listener.
 *   siteDir        the built site (_site/ or dist/; dist/_worker.js is left out)
 *   vars           extra Worker settings
 *   filterCookies  as for startHttpsOrigin
 * → { rt, stub, origin, port, launchArgs, launchOptions, migrations, close }
 */
async function startSignInWorker({ siteDir, vars = {}, filterCookies = null, origin = APP } = {}) {
  const H = await import(path.join(ROOT, "scripts/workerd-harness.mjs"));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "signin-worker-"));
  let site = siteDir;
  // scripts/build-site.mjs puts the Pages router bundle at dist/_worker.js,
  // which wrangler refuses to serve as an asset: serve a copy without it.
  if (fs.existsSync(path.join(siteDir, "_worker.js"))) {
    site = path.join(tmp, "site");
    fs.cpSync(siteDir, site, { recursive: true, filter: (f) => f !== path.join(siteDir, "_worker.js") });
  }
  const stub = googleStub({ app: origin });
  const wd = H.workdir({ siteDir: site });
  const rt = await H.start(wd, { bundleFile: H.bundle(wd).file, outbound: stub.outbound, vars: { ...stub.vars(), ...vars } });
  let https_;
  try {
    const m = await H.applyMigrations(await rt.d1(), H.migrationFiles());
    if (m.failedAt) throw new Error(`migration ${m.failedAt} failed in workerd D1: ${m.error}`);
    https_ = await startHttpsOrigin(rt, { origin, stub, filterCookies });
    return {
      ...https_, rt, stub, migrations: m.applied.length,
      close: async () => {
        await https_.close();
        await rt.dispose().catch(() => {});
        fs.rmSync(tmp, { recursive: true, force: true });
      },
    };
  } catch (e) {
    if (https_) await https_.close();
    await rt.dispose().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
}

module.exports = { APP, CLIENT_ID, CONSENT, googleStub, certificate, startHttpsOrigin, startSignInWorker, launchOptions, newContext, signIn, meUser };
