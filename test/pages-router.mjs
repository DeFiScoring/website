// Route parity: today's production path versus the Cloudflare Pages path.
//
// For every request in the matrix, two answers are produced from the same
// built site (dist/):
//
//   production  the real API Worker (worker/index.js), whose ASSETS binding
//               serves dist/ with `not_found_handling: single-page-application`
//               — exactly what wrangler.jsonc configures today
//   pages       the Pages router (dist/_worker.js), whose ASSETS serves dist/
//               the way Pages does (404.html, real 404), and whose API service
//               binding is that same real Worker
//
// Status, content type and body are compared. Every difference must be a
// documented entry in DEVIATIONS, and each documented deviation must actually
// occur, in the documented direction. Then: isolation (no binding → 503, never
// production), the canonical host (www is one 301 to the apex from the router
// exactly as from the Worker; a pages.dev host is never redirected), security
// headers, the cache override, HEAD semantics, and a signed-webhook raw-body
// pass-through.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { D1, KV } from "./d1.mjs";
import worker from "../worker/index.js";
import { build } from "../scripts/build-site.mjs";
import { MATRIX } from "../scripts/pages-smoke-matrix.mjs";
import { hmac } from "@noble/hashes/hmac.js";
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { eip191Digest } from "../worker/lib/auth.js";
import { sha256 } from "@noble/hashes/sha2.js";

const ORIGIN = "https://defiscoring.com";
const DIST = fs.mkdtempSync(path.join(os.tmpdir(), "pages-router-"));
const cleanup = () => fs.rmSync(DIST, { recursive: true, force: true });
process.once("exit", cleanup);
process.env.SITE_OUT = DIST;
process.env.SITE_TIME = "2026-12-08T00:00:00Z";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

// No third-party calls: anything a handler tries to reach answers empty.
const realFetch = globalThis.fetch;
globalThis.fetch = async () => new Response("{}", { headers: { "content-type": "application/json" } });

const TYPES = { ".html": "text/html; charset=utf-8", ".xml": "application/xml", ".txt": "text/plain",
  ".json": "application/json", ".css": "text/css", ".js": "application/javascript", ".svg": "image/svg+xml",
  ".png": "image/png", ".webmanifest": "application/manifest+json" };
function fileFor(p) {
  const rel = decodeURIComponent(p).replace(/^\/+/, "");
  const cands = rel === "" ? ["index.html"] : rel.endsWith("/") ? [rel + "index.html"] : [rel, rel + "/index.html"];
  for (const c of cands) {
    const abs = path.join(DIST, c);
    if (abs.startsWith(DIST) && fs.existsSync(abs) && fs.statSync(abs).isFile()) return c;
  }
  return null;
}
const serve = (req, rel, status = 200, extra = {}) => new Response(
  req.method === "HEAD" ? null : fs.readFileSync(path.join(DIST, rel)),
  { status, headers: { "content-type": TYPES[path.extname(rel)] || "application/octet-stream", ...extra } });
// The Worker's assets binding today: unknown paths → index.html, 200.
const workerAssets = { fetch: async (req) => serve(req, fileFor(new URL(req.url).pathname) || "index.html") };
// Pages: unknown paths → 404.html with a 404; Pages adds its own Cache-Control.
const pagesAssets = { fetch: async (req) => {
  const f = fileFor(new URL(req.url).pathname);
  return f ? serve(req, f, 200, { "cache-control": "public, max-age=0, must-revalidate" })
           : serve(req, "404.html", 404, { "cache-control": "public, max-age=0, must-revalidate" });
} };

const apiEnv = { HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new KV(), ALLOWED_ORIGINS: ORIGIN,
  SESSION_HMAC_KEY: "k", RELEASE_SHA: "test", ASSETS: workerAssets };
const ctx = { waitUntil() {} };
const api = { fetch: (req) => worker.fetch(req, apiEnv, ctx) };

// A real HTTP runtime never sends a body with a HEAD response, whatever the
// handler returned; model that, or HEAD comparisons measure the harness.
async function answer(res, method) {
  const type = (res.headers.get("content-type") || "").split(";")[0];
  const body = method === "HEAD" ? "" : await res.text();
  return { status: res.status, type, hash: crypto.createHash("sha256").update(body).digest("hex").slice(0, 12), len: body.length, res };
}

(async () => {
  try {
  await build();
  const router = (await import(path.join(DIST, "_worker.js") + "?" + Date.now())).default;
  const { routeFor, DEVIATIONS } = await import("../functions-src/pages-router.js");
  const pagesEnv = { ASSETS: pagesAssets, API: api };
  const prod  = (req) => worker.fetch(req, apiEnv, ctx).then((r) => answer(r, req.method));
  const pages = (req) => router.fetch(req, pagesEnv, ctx).then((r) => answer(r, req.method));

  let r;
  // ---- the matrix
  const staticPages = fs.readdirSync(DIST, { recursive: true })
    .filter((f) => f.endsWith("index.html")).map((f) => "/" + f.replace(/index\.html$/, ""));
  const W = "0xd8da6bf26964af9d7eed9e03e53415d37aa96045";
  const dynamic = ["/health", `/badge/${W}.svg`, `/card/${W}.svg`, `/share/${W}`, `/onchain/${W}`,
    "/api/wallet-score", `/api/wallet-score?wallet=${W}`, "/api/protocols", "/api/billing/config",
    "/api/auth/me", "/api/quota", "/api/gas", `/api/health-score/${W}/history`];
  const files = ["/robots.txt", "/sitemap.xml", "/feed.xml", "/404.html", "/release.json",
    "/assets/favicon/site.webmanifest"];
  const odd = ["/badge/", "/api/", "/api/definitely-not-a-route", "/no-such-page/", "/pricing"];

  const cases = [];
  for (const p of [...staticPages, ...dynamic, ...files, ...odd]) cases.push(["GET", p]);
  for (const p of ["/", "/pricing/", "/badge/", "/health", `/badge/${W}.svg`, `/card/${W}.svg`, `/share/${W}`, "/api/", "/api/migration/", "/api/auth/methods"])
    cases.push(["HEAD", p]);
  for (const p of ["/", "/pricing/", "/api/wallet-score", "/health"]) cases.push(["OPTIONS", p]);
  for (const p of ["/", "/profile", "/api/auth/nonce", "/pricing/"]) cases.push(["POST", p]);

  // Which differences are expected, keyed to DEVIATIONS.
  const expectedDeviation = (m, p) => {
    if (m === "GET" && p === "/badge/") return "GET /badge/";
    if (m === "GET" && p === "/no-such-page/") return "GET <unknown path>";
    if (m === "HEAD" && (p.startsWith("/badge/0x") || p.startsWith("/card/")))
      return "HEAD on a read-only dynamic resource";
    return null;
  };

  let same = 0;
  const seenDeviations = new Set();
  const unexpected = [];
  for (const [m, p] of cases) {
    const init = { method: m, headers: { origin: ORIGIN } };
    if (m === "POST") init.body = "{}";
    const a = await prod(new Request(ORIGIN + p, init));
    const b = await pages(new Request(ORIGIN + p, init));
    // API-bound requests reach the very same Worker on both paths; its bodies
    // carry timestamps, so body equality says nothing about routing. Static
    // answers must match byte for byte.
    const viaApi = routeFor(m, p.split("?")[0]) === "api";
    const eq = a.status === b.status && a.type === b.type && (viaApi || a.hash === b.hash);
    const dev = expectedDeviation(m, p);
    if (eq && !dev) { same++; continue; }
    if (!eq && dev) { seenDeviations.add(dev); continue; }
    unexpected.push({ req: `${m} ${p}`, production: [a.status, a.type, a.len], pages: [b.status, b.type, b.len], expectedDeviation: dev });
  }
  check(`every request answers identically on both paths, except documented deviations (${same}/${cases.length} identical)`,
    unexpected.length === 0, unexpected);
  for (const d of Object.keys(DEVIATIONS)) {
    check(`documented deviation actually occurs: ${d}`, seenDeviations.has(d), [...seenDeviations]);
  }
  check("all 36 dashboard pages are in the matrix", staticPages.filter((p) => p.startsWith("/dashboard/")).length === 36,
    staticPages.filter((p) => p.startsWith("/dashboard/")).length);

  // A built page under a prefix the API Worker owns is unreachable unless the
  // router serves it statically (#1035: /api/migration/ answered a JSON 404).
  const underApi = staticPages.filter((p) => ["/api/", "/onchain/", "/badge/", "/card/", "/share/"].some((x) => p.startsWith(x)));
  check(`every built page under an API prefix routes to static (${underApi.join(", ")})`,
    underApi.length > 0 && underApi.every((p) => routeFor("GET", p) === "static"),
    underApi.map((p) => [p, routeFor("GET", p)]));
  r = await pages(new Request(ORIGIN + "/api/migration/"));
  check("GET /api/migration/ is the migration notes page on Pages (200 HTML)", r.status === 200 && r.type === "text/html", [r.status, r.type]);
  // The same holds in production, where the Worker decides.
  const shadowed = [];
  for (const p of underApi.filter((x) => x.startsWith("/api/"))) for (const m of ["GET", "HEAD"]) {
    const a = await prod(new Request(ORIGIN + p, { method: m }));
    if (a.status !== 200 || a.type !== "text/html") shadowed.push([m, p, a.status, a.type]);
  }
  check("the Worker serves every built page under /api/ as a page", shadowed.length === 0, shadowed);

  // ---- each deviation, in its documented direction
  r = await pages(new Request(ORIGIN + "/badge/"));
  check("GET /badge/ is the embed page on Pages (200 HTML)", r.status === 200 && r.type === "text/html", [r.status, r.type]);
  r = await prod(new Request(ORIGIN + "/badge/"));
  check("…where production answers a 400 SVG", r.status === 400 && r.type === "image/svg+xml", [r.status, r.type]);
  r = await pages(new Request(ORIGIN + "/no-such-page/"));
  check("an unknown page is a real 404 on Pages", r.status === 404 && r.type === "text/html", [r.status, r.type]);
  const get = await pages(new Request(`${ORIGIN}/badge/${W}.svg`));
  const head = await router.fetch(new Request(`${ORIGIN}/badge/${W}.svg`, { method: "HEAD" }), pagesEnv, ctx);
  check("HEAD on a badge has the GET status and content type", head.status === get.status &&
    head.headers.get("content-type") === get.res.headers.get("content-type"), [head.status, head.headers.get("content-type")]);
  check("…and an empty body", (await head.text()) === "");

  // ---- routing contract, as a pure function
  const contract = [
    ["GET", "/", "static"], ["POST", "/", "api"], ["POST", "/profile", "api"], ["GET", "/api/", "static"],
    ["GET", "/api/wallet-score", "api"], ["GET", "/badge/", "static"], ["GET", `/badge/${W}.svg`, "api"],
    ["GET", "/health", "api"], ["GET", "/onchain/x", "api"], ["GET", "/card/x", "api"], ["GET", "/share/x", "api"],
    ["OPTIONS", "/pricing/", "api"], ["GET", "/pricing/", "static"], ["GET", "/assets/js/auth.js", "static"],
  ];
  for (const [m, p, want] of contract) check(`routeFor(${m} ${p}) is ${want}`, routeFor(m, p) === want, routeFor(m, p));

  // ---- isolation: a preview with no API binding never reaches production
  const isolated = { ASSETS: pagesAssets };
  for (const [m, p] of [["GET", `/api/wallet-score?wallet=${W}`], ["POST", "/api/webhooks/stripe"], ["POST", "/api/alerts/channels"], ["POST", "/api/alerts/channels/ch1/code"], ["GET", "/health"], ["POST", "/"]]) {
    const res = await router.fetch(new Request(ORIGIN + p, { method: m, body: m === "POST" ? "{}" : undefined }), isolated, ctx);
    const j = await res.json().catch(() => ({}));
    check(`unbound preview: ${m} ${p} → 503 api_not_bound`, res.status === 503 && j.error === "api_not_bound", [res.status, j]);
  }
  r = await router.fetch(new Request(ORIGIN + "/pricing/"), isolated, ctx);
  check("unbound preview still serves static pages", r.status === 200);

  // ---- canonical host: after the cutover www lands on this router, not on
  // the Worker's route. Every request on www must be one 301 to the same path
  // and query on the apex, whichever of the two receives it, and never a
  // second copy of the site. Every smoke-matrix row, three methods, a query.
  const WWW = `https://${MATRIX.hosts.www}`;
  const QUERY = "?canary=www&x=1";
  const wwwCases = [["GET", "/"], ["POST", "/profile" + QUERY], ["OPTIONS", "/api/wallet-score" + QUERY]];
  for (const row of MATRIX.rows) for (const m of ["GET", "HEAD", "POST"]) wwwCases.push([m, row.path + QUERY]);
  const onWww = (m, p, base = WWW) => new Request(base + p, { method: m, headers: { origin: base }, body: m === "POST" ? "{}" : undefined });
  const hop = (res) => [res.status, res.headers.get("location")];
  const notRedirected = [], unlikeWorker = [], secondHop = [];
  for (const [m, p] of wwwCases) {
    const viaRouter = hop(await router.fetch(onWww(m, p), pagesEnv, ctx));
    const viaWorker = hop(await worker.fetch(onWww(m, p), apiEnv, ctx));
    if (viaRouter[0] !== 301 || viaRouter[1] !== ORIGIN + p) notRedirected.push([m, p, ...viaRouter]);
    if (viaRouter[0] !== viaWorker[0] || viaRouter[1] !== viaWorker[1]) unlikeWorker.push([m, p, viaRouter, viaWorker]);
    if (viaRouter[0] !== 301 || !viaRouter[1]) continue;
    // What a client does with a 301: the same request again, a POST as a GET.
    const next = await router.fetch(new Request(viaRouter[1], { method: m === "POST" ? "GET" : m, headers: { origin: ORIGIN } }), pagesEnv, ctx);
    if (new URL(viaRouter[1]).hostname !== MATRIX.hosts.apex || (next.status >= 300 && next.status < 400)) secondHop.push([m, p, next.status, next.headers.get("location")]);
  }
  check(`www: all ${wwwCases.length} requests (every matrix row as GET, HEAD and POST, with a query) answer 301 to the same path and query on the apex`,
    wwwCases.length === MATRIX.rows.length * 3 + 3 && notRedirected.length === 0, notRedirected.slice(0, 5));
  check("www: the Worker answers each with the same status and Location", unlikeWorker.length === 0, unlikeWorker.slice(0, 5));
  check("www: following the Location once lands on the apex and is never another redirect", secondHop.length === 0, secondHop.slice(0, 5));
  r = await router.fetch(onWww("GET", "/pricing/" + QUERY), pagesEnv, ctx);
  check("www: the redirect carries the security headers and no page body",
    !!r.headers.get("strict-transport-security") && (await r.text()) === "", [r.headers.get("strict-transport-security")]);
  const unboundWww = [];
  for (const [m, p] of [["GET", "/pricing/" + QUERY], ["GET", "/health" + QUERY], ["POST", "/api/webhooks/stripe"]]) {
    const got = hop(await router.fetch(onWww(m, p), isolated, ctx));
    if (got[0] !== 301 || got[1] !== ORIGIN + p) unboundWww.push([m, p, ...got]);
  }
  check("www: a deployment with no API binding redirects too (static and dynamic paths alike)", unboundWww.length === 0, unboundWww);
  // Only the www host. A preview, the production alias, an immutable
  // deployment, a local server and a look-alike name are served, not moved.
  const redirectedElsewhere = [];
  for (const base of ["https://pr-12.defiscoring-web.pages.dev", "https://defiscoring-web.pages.dev",
    "https://0a1b2c3d.defiscoring-web.pages.dev", "http://127.0.0.1:8788", "https://www.defiscoring.com.example"]) {
    const page = await router.fetch(onWww("GET", "/pricing/" + QUERY, base), isolated, ctx);
    const dyn = await router.fetch(onWww("GET", "/health" + QUERY, base), isolated, ctx);
    const j = await dyn.json().catch(() => ({}));
    if (page.status !== 200 || page.headers.get("location") || dyn.status !== 503 || j.error !== "api_not_bound" || dyn.headers.get("location"))
      redirectedElsewhere.push([base, page.status, page.headers.get("location"), dyn.status, j.error]);
  }
  check("a preview or pages.dev host is never redirected: pages are served and unbound dynamic routes stay 503 api_not_bound",
    redirectedElsewhere.length === 0, redirectedElsewhere);

  // ---- headers on static responses
  const hdr = (await router.fetch(new Request(ORIGIN + "/pricing/"), pagesEnv, ctx)).headers;
  for (const h of ["strict-transport-security", "content-security-policy", "x-frame-options", "x-content-type-options"])
    check(`static pages carry ${h}`, !!hdr.get(h), hdr.get(h));
  const asset = await router.fetch(new Request(ORIGIN + "/assets/js/auth.js?v=1765000000"), pagesEnv, ctx);
  check("a versioned asset gets the immutable policy, overriding Pages' own Cache-Control",
    asset.headers.get("cache-control") === "public, max-age=31536000, immutable", asset.headers.get("cache-control"));
  check("HTML stays must-revalidate", hdr.get("cache-control") === "public, max-age=0, must-revalidate", hdr.get("cache-control"));

  // ---- the Stripe webhook's raw bytes and headers reach the API untouched
  let seen = null;
  const echo = { fetch: async (req) => {
    const buf = Buffer.from(await req.arrayBuffer());
    seen = { method: req.method, sha: crypto.createHash("sha256").update(buf).digest("hex"),
      sig: req.headers.get("stripe-signature"), cookie: req.headers.get("cookie"), origin: req.headers.get("origin"),
      url: req.url, ip: req.headers.get("cf-connecting-ip"), ua: req.headers.get("user-agent"),
      length: req.headers.get("content-length"), bytes: buf.length };
    const h = new Headers({ "content-type": "application/json" });
    h.append("set-cookie", "dfs_session=s2; Path=/; HttpOnly; Secure; SameSite=Lax");
    h.append("set-cookie", "dfs_csrf=c2; Path=/; Secure; SameSite=Strict");
    return new Response("ok", { headers: h });
  } };
  const raw = Buffer.from('{"id":"evt_1","type":"customer.subscription.updated","data":{"object":{"x":"é\\n  "}}}');
  const echoed = await router.fetch(new Request(`${ORIGIN}/api/webhooks/stripe?x=1`, { method: "POST", body: raw,
    headers: { "stripe-signature": "t=1,v1=abc", cookie: "dfs_session=s1", origin: ORIGIN, "content-type": "application/json",
      "cf-connecting-ip": "203.0.113.7", "user-agent": "Stripe/1.0 (+https://stripe.com/docs/webhooks)", "content-length": String(raw.length) } }),
    { ASSETS: pagesAssets, API: echo }, ctx);
  check("webhook body reaches the API byte-for-byte",
    seen && seen.sha === crypto.createHash("sha256").update(raw).digest("hex"), seen);
  check("…with its signature header, cookie, origin and query intact",
    seen && seen.sig === "t=1,v1=abc" && seen.cookie === "dfs_session=s1" && seen.origin === ORIGIN && seen.url.endsWith("?x=1"), seen);
  // The Worker's rate limits key on cf-connecting-ip and its body limits read
  // the length: the router must not drop or rewrite either (#80 "limits").
  check("…and the client IP (rate-limit key), user agent and content length intact",
    seen && seen.ip === "203.0.113.7" && /^Stripe\/1\.0/.test(seen.ua) && (seen.length === null || seen.length === String(raw.length)) && seen.bytes === raw.length, seen);
  check("several Set-Cookie headers from the API reach the client separately, unmerged",
    JSON.stringify(echoed.headers.getSetCookie()) === JSON.stringify(["dfs_session=s2; Path=/; HttpOnly; Secure; SameSite=Lax", "dfs_csrf=c2; Path=/; Secure; SameSite=Strict"]),
    echoed.headers.getSetCookie());
  const headEcho = await router.fetch(new Request(`${ORIGIN}/share/${W}`, { method: "HEAD" }), { ASSETS: pagesAssets, API: echo }, ctx);
  check("…also on a HEAD answered from GET (/share/*)", headEcho.headers.getSetCookie().length === 2 && (await headEcho.text()) === "", headEcho.headers.getSetCookie());

  // ---- a real Stripe signature, verified by the real Worker on both paths
  // (#80): the router hands over the exact bytes, so a good signature is
  // accepted and a one-byte change is refused, identically.
  const SECRET = "whsec_pages_router_test";
  const stripeEnv = { ...apiEnv, HEALTH_DB: new D1("./migrations"), STRIPE_WEBHOOK_SECRET: SECRET, STRIPE_SECRET_KEY: "sk_test_x", STRIPE_PRICE_ID_PRO: "price_x" };
  const stripePagesEnv = { ASSETS: pagesAssets, API: { fetch: (req) => worker.fetch(req, stripeEnv, ctx) } };
  const signed = (body, t = Math.floor(Date.now() / 1000)) =>
    `t=${t},v1=${Buffer.from(hmac(sha256, new TextEncoder().encode(SECRET), new TextEncoder().encode(`${t}.${body}`))).toString("hex")}`;
  const hook = (body, sig) => new Request(`${ORIGIN}/api/webhooks/stripe`, { method: "POST", body: Buffer.from(body),
    headers: { "content-type": "application/json", "stripe-signature": sig } });
  const sigResults = {};
  for (const [label, fetcher] of [["production", (q) => worker.fetch(q, stripeEnv, ctx)], ["pages", (q) => router.fetch(q, stripePagesEnv, ctx)]]) {
    const body = `{"id":"evt_router_${label}","type":"ping.unknown","data":{"object":{"x":"é\\n  \u00a0"}}}`;
    const sig = signed(body);
    const good = await fetcher(hook(body, sig));
    const bad = await fetcher(hook(body.replace("ping", "pinG"), sig));
    sigResults[label] = { good: [good.status, (await good.json().catch(() => ({}))).success], bad: [bad.status, (await bad.json().catch(() => ({}))).error] };
  }
  for (const label of ["production", "pages"]) {
    check(`Stripe webhook via ${label}: a correctly signed body is accepted (200)`, sigResults[label].good[0] === 200 && sigResults[label].good[1] === true, sigResults[label]);
    check(`Stripe webhook via ${label}: the same signature over a body one byte different is 400 invalid_signature`,
      sigResults[label].bad[0] === 400 && sigResults[label].bad[1] === "invalid_signature", sigResults[label]);
  }

  // ---- SIWE host binding through the router (#80). The Worker verifies the
  // signed message's domain; after Pages forwards a request, the Worker must
  // see the same URL, Host and Origin the browser sent, so the domain is
  // judged against the host the visitor actually signed on. Synthetic key
  // (all 0x2a bytes); production's ALLOWED_ORIGINS, read from wrangler.jsonc.
  {
    const ALLOWED = (fs.readFileSync("wrangler.jsonc", "utf8").match(/"ALLOWED_ORIGINS":\s*"([^"]*)"/) || [])[1];
    const key = new Uint8Array(32).fill(0x2a);
    const addr = "0x" + Buffer.from(keccak_256(secp256k1.getPublicKey(key, false).slice(1))).toString("hex").slice(-40);
    const sign = (msg) => { const sig = secp256k1.sign(eip191Digest(msg), key); return "0x" + Buffer.from(sig.toCompactRawBytes()).toString("hex") + (27 + sig.recovery).toString(16); };
    const isoNow = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
    const message = ({ domain, uri, address, nonce }) => [`${domain} wants you to sign in with your Ethereum account:`, address, "",
      "Sign in to DeFi Scoring.", "", `URI: ${uri}`, "Version: 1", "Chain ID: 1", `Nonce: ${nonce}`, `Issued At: ${isoNow()}`].join("\n");
    const siweEnv = { ...apiEnv, HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new KV(), SESSION_HMAC_KEY: "pages-router-siwe", ALLOWED_ORIGINS: ALLOWED };
    const seenByWorker = [];
    const siwePagesEnv = { ASSETS: pagesAssets, API: { fetch: (req) => {
      seenByWorker.push({ url: req.url, host: new URL(req.url).host, origin: req.headers.get("origin") });
      return worker.fetch(req, siweEnv, ctx);
    } } };
    // One sign-in, entirely through the router, as a page on `host` makes it.
    const signIn = async (host, domain = new URL(host).host) => {
      const n = await router.fetch(new Request(`${host}/api/auth/nonce?address=${addr}`, { headers: { origin: host } }), siwePagesEnv, ctx);
      const nj = await n.json().catch(() => ({}));
      if (!nj.nonce) return { status: n.status, error: nj.error || "no_nonce" };
      const msg = message({ domain, uri: `${host}/`, address: nj.address_checksum, nonce: nj.nonce });
      const v = await router.fetch(new Request(`${host}/api/auth/verify`, { method: "POST",
        headers: { origin: host, "content-type": "application/json" }, body: JSON.stringify({ message: msg, signature: sign(msg) }) }), siwePagesEnv, ctx);
      const vj = await v.json().catch(() => ({}));
      return { status: v.status, success: vj.success === true, error: vj.error, cookie: v.headers.getSetCookie().join("; ") };
    };
    const allowedList = String(ALLOWED || "").split(",").map((s) => s.trim()).filter(Boolean);
    const parsed = (origin) => { try { return new URL(origin); } catch { return null; } };
    check("SIWE: production's ALLOWED_ORIGINS lists the apex and no pages.dev host",
      allowedList.some((origin) => { const u = parsed(origin); return u && u.protocol === "https:" && u.hostname === "defiscoring.com"; }) &&
      allowedList.every((origin) => { const host = parsed(origin)?.hostname || ""; return host !== "pages.dev" && !host.endsWith(".pages.dev"); }),
      ALLOWED);
    seenByWorker.length = 0;
    const apex = await signIn(ORIGIN);
    check("SIWE via pages on the apex: a message for defiscoring.com verifies and the session cookie reaches the browser",
      apex.status === 200 && apex.success && /dfs_session=|ds_session=/.test(apex.cookie), apex);
    check("SIWE via pages: the Worker sees the browser's URL, Host and Origin unchanged",
      seenByWorker.length === 2 && seenByWorker.every((x) => x.host === "defiscoring.com" && x.origin === ORIGIN && x.url.startsWith(ORIGIN + "/api/auth/")), seenByWorker);
    const PAGES_DEV = "https://defiscoring-web.pages.dev";
    const own = await signIn(PAGES_DEV);
    check("SIWE via pages on a pages.dev host: a message for that host is refused (domain_mismatch), no cookie",
      own.status === 401 && own.error === "domain_mismatch" && !own.cookie, own);
    const replay = await signIn(PAGES_DEV, "defiscoring.com");
    check("SIWE via pages on a pages.dev host: a message for the apex, signed on pages.dev, is refused (host mismatch), no cookie",
      replay.status === 401 && replay.error === "domain_mismatch" && !replay.cookie, replay);
    const phish = await signIn(ORIGIN, "phish.example");
    check("SIWE via pages on the apex: a message for another domain is refused (domain_mismatch)",
      phish.status === 401 && phish.error === "domain_mismatch" && !phish.cookie, phish);
    const www = await router.fetch(new Request("https://www.defiscoring.com/api/auth/verify", { method: "POST",
      headers: { origin: "https://www.defiscoring.com", "content-type": "application/json" }, body: "{}" }), siwePagesEnv, ctx);
    check("SIWE via pages on www: verify is a 301 to the apex and never reaches the Worker",
      www.status === 301 && www.headers.get("location") === ORIGIN + "/api/auth/verify" && !seenByWorker.some((x) => x.host.startsWith("www.")), [www.status, www.headers.get("location")]);
  }

  // ---- what a Pages deployment can run (#80): requests only. No scheduled
  // (cron), queue or email handler, so a preview cannot run the Worker's
  // crons, consume its queues or send its alerts.
  check("the bundled router exports only fetch", JSON.stringify(Object.keys(router)) === '["fetch"]', Object.keys(router));
  const routerSrc = (await import("../functions-src/pages-router.js")).default;
  check("…and so does its source", JSON.stringify(Object.keys(routerSrc)) === '["fetch"]', Object.keys(routerSrc));

  const headMethods = [await prod(new Request(ORIGIN + "/api/auth/methods", { method: "HEAD" })),
    await pages(new Request(ORIGIN + "/api/auth/methods", { method: "HEAD" }))];
  check("HEAD /api/auth/methods: both paths return 404 JSON headers and no body",
    headMethods.every((x) => x.status === 404 && x.type === "application/json" && x.len === 0), headMethods);
  check("HEAD /api/auth/methods is routed to the API on Pages", routeFor("HEAD", "/api/auth/methods") === "api");

  fs.rmSync(DIST, { recursive: true, force: true });
  globalThis.fetch = realFetch;
  const failed = results.filter((x) => !x.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  if (failed.length) process.exitCode = 1;
  } finally { cleanup(); globalThis.fetch = realFetch; }
})().catch((e) => { console.error("HARNESS ERROR", e); process.exitCode = 2; });
