#!/usr/bin/env node
// Account sign-in (#256, on main) through the Pages router (#86): does the
// split between static Pages and the API Worker keep every account flow
// working? Local only: the router and the real worker/index.js run in-process,
// the static side is the tree's dist/, D1/KV are the test shims, and Google
// and Gmail are stubbed. No real OAuth, email, cookie or credential is used.
//
//   node scripts/build-site.mjs                  # in a tree that has #86
//   node test/acceptance/account-pages.mjs [--root <tree>] [--json]
//
// --root is a checkout containing both PRs (e.g. a local merge of #86 into
// main). Without functions-src/pages-router.js or dist/ the run reports
// "not tested" and exits 0: nothing is claimed for a build that is not there.
import fs from "node:fs";
import path from "node:path";
import { generateKeyPairSync } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const arg = (k) => { const i = process.argv.indexOf(k); return i > -1 ? process.argv[i + 1] : null; };
const ROOT = path.resolve(arg("--root") || path.join(here, "..", ".."));
// PAGES_DIST: a Pages build kept elsewhere (tests.yml). CI must have one, so a
// missing build fails there instead of reporting "not tested".
const DIST = process.env.PAGES_DIST || path.join(ROOT, "dist");
const need = ["functions-src/pages-router.js", "worker/index.js", "test/d1.mjs", path.join(DIST, "index.html")];
const missing = need.filter((f) => !fs.existsSync(path.resolve(ROOT, f)));
if (missing.length) {
  console.log(`not tested: ${missing.join(", ")} missing under ${ROOT} (needs #86's router and a built dist/)`);
  process.exit(process.env.PAGES_DIST || process.env.GITHUB_ACTIONS ? 1 : 0);
}
const imp = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);
const { default: router, routeFor } = await imp("functions-src/pages-router.js");
const { default: worker } = await imp("worker/index.js");
const { D1, KV } = await imp("test/d1.mjs");

const APP = "https://app.example.test";
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "application/javascript", ".css": "text/css", ".json": "application/json", ".xml": "application/xml", ".txt": "text/plain" };
// Pages static assets: directory → index.html, extensionless → .html, else 404.html with 404.
const ASSETS = {
  async fetch(request) {
    const p = decodeURIComponent(new URL(request.url).pathname);
    let f = path.join(DIST, p);
    if (!f.startsWith(DIST)) return new Response("forbidden", { status: 403 });
    if (fs.existsSync(f) && fs.statSync(f).isDirectory()) f = path.join(f, "index.html");
    else if (!fs.existsSync(f) && fs.existsSync(f + ".html")) f += ".html";
    if (!fs.existsSync(f)) return new Response(fs.readFileSync(path.join(DIST, "404.html")), { status: 404, headers: { "content-type": TYPES[".html"] } });
    return new Response(fs.readFileSync(f), { status: 200, headers: { "content-type": TYPES[path.extname(f)] || "application/octet-stream" } });
  },
};

const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" });
const workerEnv = {
  HEALTH_DB: new D1(path.join(ROOT, "migrations")), DEFI_CACHE: new KV(), SESSION_HMAC_KEY: "fixture-only",
  ACCOUNT_API_ORIGIN: APP, ACCOUNT_APP_ORIGIN: APP, AUTH_EMAIL_ENABLED: "true",
  GOOGLE_SA_EMAIL: "sender@example.test", GMAIL_SENDER: "sender@example.test", GOOGLE_SA_PRIVATE_KEY: key,
  AUTH_GOOGLE_ENABLED: "true", GOOGLE_CLIENT_ID: "fixture-client.apps.googleusercontent.com", GOOGLE_CLIENT_SECRET: "fixture-only",
  STRIPE_SECRET_KEY: "fixture-only",
};
const pagesEnv = { ASSETS, API: { fetch: (req) => worker.fetch(req, workerEnv) } };
const previewEnv = { ASSETS }; // a preview deployment without the API binding

// Third parties: Gmail captures the code; Google token/keys are refused
// (no real OAuth); anything else is a test failure.
let delivered = null;
const outbound = [];
globalThis.fetch = async (raw, opts = {}) => {
  const u = new URL(typeof raw === "string" ? raw : raw.url);
  outbound.push(u.hostname);
  if (u.href === "https://oauth2.googleapis.com/token" && String(opts.body || "").includes("jwt-bearer")) return Response.json({ access_token: "fixture", expires_in: 3600 });
  if (u.hostname === "gmail.googleapis.com") {
    const mime = Buffer.from(JSON.parse(opts.body).raw, "base64url").toString("utf8");
    delivered = /Enter (\d{8}) in the DeFi Scoring sign-in form/.exec(mime)?.[1] ?? null;
    return Response.json({ id: "fixture" });
  }
  return new Response("blocked by test", { status: 599 });
};

const results = [];
const ok = (cond, name, detail) => { results.push({ ok: !!cond, name, detail: cond ? undefined : detail }); };
const req = (p, { method = "GET", body, cookie, origin = APP } = {}) => new Request(APP + p, {
  method, redirect: "manual",
  headers: { origin, "cf-connecting-ip": "192.0.2.10", ...(cookie ? { cookie } : {}), ...(body ? { "content-type": "application/json" } : {}) },
  ...(body ? { body: JSON.stringify(body) } : {}),
});
const viaPages = (p, o) => router.fetch(req(p, o), pagesEnv);
const direct = (p, o) => worker.fetch(req(p, o), workerEnv);

// 1. Static account pages come from dist/ with Pages' security headers.
for (const p of ["/account/", "/account/privacy"]) {
  const r = await viaPages(p);
  const html = await r.text();
  ok(r.status === 200 && /<html/i.test(html), `GET ${p} is served by Pages from dist/`, `${r.status}`);
  ok(routeFor("GET", p) === "static", `GET ${p} routes static`, routeFor("GET", p));
}
{
  const r = await viaPages("/account/");
  ok(!!r.headers.get("content-security-policy") || !!r.headers.get("x-content-type-options"), "account page carries the edge security headers", [...r.headers.keys()].join(","));
  const html = await r.text();
  ok(/auth\.js|data-auth|sign in/i.test(html), "account page ships the sign-in UI", "no auth.js / sign-in markup in dist/account/");
}

// 2. Every account API route reaches the Worker through the router, same answer as direct.
for (const p of ["/api/auth/methods", "/api/auth/me", "/api/auth/identities", "/api/auth/nonce"]) {
  const [a, b] = [await viaPages(p), await direct(p)];
  ok(routeFor("GET", p) === "api" && a.status === b.status, `GET ${p}: router ${a.status} = worker ${b.status}`, `${a.status} vs ${b.status}`);
}

// 3. Email sign-in end to end through the router: start (202), code, verify, session cookie, /me.
{
  const start = await viaPages("/api/auth/email/start", { method: "POST", body: { email: "fixture@example.test" } });
  const { challenge_id } = start.status === 202 ? await start.json() : {};
  ok(start.status === 202 && challenge_id && delivered, "POST /api/auth/email/start through the router: 202, code sent to the stub mailbox", `${start.status}`);
  const bad = await viaPages("/api/auth/email/start", { method: "POST", body: { email: "fixture@example.test" }, origin: "https://elsewhere.example.test" });
  ok(bad.status === 403, "a cross-origin start is refused through the router (CSRF guard intact)", `${bad.status}`);
  const v = await viaPages("/api/auth/email/verify", { method: "POST", body: { challenge_id, code: delivered } });
  const setCookie = v.headers.get("set-cookie") || "";
  ok(v.status === 200 && /HttpOnly/i.test(setCookie) && /Secure/i.test(setCookie), "verify through the router sets an HttpOnly Secure session cookie", `${v.status} ${setCookie.replace(/=[^;]+/, "=…")}`);
  const cookie = setCookie.split(";")[0];
  const me = await viaPages("/api/auth/me", { cookie });
  const mj = me.status === 200 ? await me.json() : {};
  ok(me.status === 200 && mj.success !== false && !!(mj.user || mj.account || mj.identities || mj.authenticated), "the cookie from the router authenticates /api/auth/me through the router", `${me.status} ${JSON.stringify(mj).slice(0, 120)}`);
  const out = await viaPages("/api/auth/logout", { method: "POST", cookie, body: {} });
  ok(out.status === 200 || out.status === 204, "logout through the router", `${out.status}`);
}

// 4. Google: start redirects to Google with a callback on the API origin; a
// denied callback lands on a static page Pages can serve.
{
  const s = await viaPages("/api/auth/google/start");
  const loc = s.headers.get("location") || "";
  ok([302, 303].includes(s.status) && /^https:\/\/accounts\.google\.com\//.test(loc), "GET /api/auth/google/start through the router redirects to Google", `${s.status} ${loc.slice(0, 60)}`);
  const g = loc ? new URL(loc).searchParams : new URLSearchParams();
  const cb = g.get("redirect_uri") || "";
  // Compare the parsed origin, not a prefix: "https://app.example.test.evil"
  // starts with APP and is somebody else's host.
  const cbUrl = URL.canParse(cb) ? new URL(cb) : null;
  ok(!!cbUrl && cbUrl.origin === new URL(APP).origin && routeFor("GET", cbUrl.pathname) === "api", `its redirect_uri ${cbUrl ? cbUrl.pathname : "(none)"} routes to the API Worker`, cb);
  const binding = (s.headers.get("set-cookie") || "").split(";")[0];
  ok(/Secure/i.test(s.headers.get("set-cookie") || "") && !!binding, "the browser-binding cookie survives the router", s.headers.get("set-cookie"));
  // The user refuses at Google: the callback carries the real state and binding cookie.
  const c = await viaPages(`/api/auth/google/callback?error=access_denied&state=${encodeURIComponent(g.get("state") || "")}`, { cookie: binding });
  const back = c.headers.get("location") || "";
  ok([302, 303].includes(c.status) && back.startsWith(APP + "/account/"), "a refused Google callback redirects to /account/", `${c.status} ${back}`);
  if (back) {
    const landing = await viaPages(new URL(back).pathname + new URL(back).search);
    ok(landing.status === 200, `the landing page ${new URL(back).pathname} is served by Pages`, `${landing.status}`);
  }
}

// 5. Preview isolation: without the API binding nothing reaches a Worker.
{
  const r = await router.fetch(req("/api/auth/email/start", { method: "POST", body: { email: "fixture@example.test" } }), previewEnv);
  const j = await r.json().catch(() => ({}));
  ok(r.status === 503 && j.error === "api_not_bound", "a preview without the API binding answers 503 api_not_bound for account writes", `${r.status} ${j.error}`);
  const page = await router.fetch(req("/account/"), previewEnv);
  ok(page.status === 200, "the account page still renders on a preview", `${page.status}`);
}
ok(outbound.every((h) => h === "gmail.googleapis.com" || h === "oauth2.googleapis.com"), "no request left for any host but the stubbed Gmail/Google token endpoints", [...new Set(outbound)].join(","));

const failed = results.filter((r) => !r.ok);
if (process.argv.includes("--json")) console.log(JSON.stringify({ root: ROOT, results }, null, 2));
else {
  for (const r of results) console.log(`${r.ok ? "  ✓" : "  ✗"} ${r.name}${r.ok ? "" : `\n      ${r.detail}`}`);
  console.log(failed.length ? `\n${failed.length} of ${results.length} failed` : `\n${results.length} passed`);
}
process.exitCode = failed.length ? 1 : 0;
