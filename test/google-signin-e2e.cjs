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
// The stub, the listener and the workerd setup live in test/lib/https-session.cjs,
// shared with other browser suites that need a real session (#565). Its
// launch options also drop the *_proxy variables from the browser's
// environment: chrome-headless-shell honours them even with --no-proxy-server.
//
// Fixture identities only (example.test). No real credential, mailbox or
// account; no connection leaves the machine.
//
//   npm run build && node test/google-signin-e2e.cjs        (dist/; CI: the browser job's _site/)
//   node test/google-signin-e2e.cjs --site <dir>             (any other build)
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");
const HS = require("./lib/https-session.cjs");

const args = process.argv.slice(2);
// --site, else SITE_DIR, else dist/ (npm run build) or _site/: test/lib/site-dir.cjs.
const SITE = require("./lib/site-dir.cjs").siteDir({ explicit: args.includes("--site") ? args[args.indexOf("--site") + 1] : undefined });
const APP = HS.APP;                                // the harness dispatches on this origin
const CONSENT = HS.CONSENT;

let passed = 0, failed = 0;
function ok(name, cond, detail) {
  if (cond) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}${detail === undefined ? "" : `  (${JSON.stringify(detail)})`}`); }
  return !!cond;
}

// The Google stub, the HTTPS listener and the workerd setup are shared with
// other browser suites in test/lib/https-session.cjs. `google` is the stub's
// record of consent visits, token exchanges, mails and refused requests.
let google;
let dropSessionCookie = false;   // the "browser does not keep the cookie" case
const filterCookies = (cookies) => dropSessionCookie ? cookies.filter((c) => !c.startsWith("ds_session=")) : cookies;

// ---- browser helpers --------------------------------------------------------------------------
async function newContext(browser) {
  google.consentMode = "allow";
  return HS.newContext(browser);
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
const meUser = HS.meUser;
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
  // Email sign-in through the shared helper: the code is read from the
  // stubbed Gmail send.
  const mailsBefore = google.mails.length;
  const { page, code, mail } = await HS.signIn(context, APP, { method: "email", stub: google, email: "link@example.test" });
  ok("email sign-in: the code arrives through the stubbed Gmail send only", !!code && google.mails.length > mailsBefore && /To: link@example\.test/.test(mail), code ? mail.slice(0, 120) : await page.locator("#account-error, #account-status").allTextContents());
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
  google.consentMode = "deny";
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
  let browser, origin;
  try {
    origin = await HS.startSignInWorker({ siteDir: SITE, filterCookies });
    google = origin.stub;
    browser = await chromium.launch(origin.launchOptions());
    console.log(`workerd + HTTPS on 127.0.0.1:${origin.port} as ${APP}; ${origin.migrations} migrations`);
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
    if (origin) await origin.close();
  }
  console.log(`\ngoogle-signin-e2e: ${passed}/${passed + failed} passed; token exchanges ${google ? google.exchanges.length : 0}; outbound refused ${google ? google.refused.length : 0}`);
  return failed ? 1 : 0;
}
main().then((code) => process.exit(code), (e) => {
  console.error(`google-signin-e2e: stopped before the summary (${passed} passed, ${failed} failed so far): ${e && e.stack || e}`);
  process.exit(1);
});
