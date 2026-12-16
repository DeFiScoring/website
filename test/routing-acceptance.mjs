// Routing, forwarding and security acceptance (#80). Offline: the real API
// Worker (worker/index.js) and the Pages router source (functions-src/
// pages-router.js) with stub bindings; no network.
//
// Covers what the other routing suites leave implicit:
//   - CSRF guard on every mutating /api method (item 20);
//   - the rate-limit groups api.md documents, and that groups are separate (21);
//   - /health is liveness only: it reads no store and has a fixed shape (10);
//   - legacy POST / and POST /profile answer exactly as POST /api/profile (6, 7);
//   - HSTS and CSP on Worker JSON, SVG and the router's own 503 (23);
//   - method, headers, query and body survive Pages → Worker forwarding,
//     PUT/PATCH/DELETE and binary bodies included (16, 17, 18);
//   - docs never describe the workers.dev alias as staging (33).
//
// GET/HEAD-only paths, /health methods and private caching are enforced by
// worker/lib/route-guards.js (#80). KNOWN_GAPS is empty; a future entry is a
// strict expected failure that fails this suite once it starts passing.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { KV } from "./d1.mjs";
import worker from "../worker/index.js";
import router from "../functions-src/pages-router.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, ok, detail) {
  results.push(!!ok);
  console.log((ok ? "PASS  " : "FAIL  ") + name + (ok ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 400)));
}
const KNOWN_GAPS = {};
function knownGap(id, name, ok, detail) {
  const owner = KNOWN_GAPS[id];
  if (!owner) return check(name, ok, detail);
  if (ok) check(`${name} — listed as an expected failure (${owner}) but now passes; remove it from KNOWN_GAPS`, false, detail);
  else console.log(`XFAIL ${name}  [${owner}]`);
}

const HOST = "https://defiscoring.example.test";
const ASSETS = { async fetch() { return new Response("ASSETS_MARKER", { headers: { "content-type": "text/html" } }); } };
const ctx = { waitUntil() {} };
const baseEnv = (extra = {}) => ({ ASSETS, DEFI_CACHE: new KV(), ALLOWED_ORIGINS: "https://defiscoring.example.test", SESSION_HMAC_KEY: "k", RELEASE_SHA: "test", ...extra });
async function call(env, p, init = {}) {
  const r = await worker.fetch(new Request(HOST + p, init), env, ctx);
  const text = await r.text();
  let body = text; try { body = JSON.parse(text); } catch {}
  return { status: r.status, headers: r.headers, body, text };
}

// ── CSRF (item 20) ──────────────────────────────────────────────────────────
{
  const mutating = [["POST", "/api/auth/logout"], ["DELETE", "/api/keys/key_x"], ["POST", "/api/billing/checkout"], ["PUT", "/api/alerts/rules/r1"], ["PATCH", "/api/views/v1"]];
  for (const [method, p] of mutating) {
    const env = baseEnv();
    const evil = await call(env, p, { method, headers: { Origin: "https://evil.example", "content-type": "application/json" }, body: "{}" });
    const xsite = await call(env, p, { method, headers: { "Sec-Fetch-Site": "cross-site", "content-type": "application/json" }, body: "{}" });
    const nul = await call(env, p, { method, headers: { Origin: "null", "content-type": "application/json" }, body: "{}" });
    const same = await call(env, p, { method, headers: { Origin: HOST, "content-type": "application/json" }, body: "{}" });
    check(`CSRF ${method} ${p}: foreign Origin → 403 origin_not_allowed; cross-site fetch with no Origin → 403 cross_site_request_blocked; Origin null → 403 invalid_origin`,
      evil.status === 403 && evil.body.reason === "origin_not_allowed" && xsite.status === 403 && xsite.body.reason === "cross_site_request_blocked"
      && nul.status === 403 && nul.body.reason === "invalid_origin", { evil: [evil.status, evil.body.reason], xsite: [xsite.status, xsite.body.reason], nul: [nul.status, nul.body.reason] });
    check(`CSRF ${method} ${p}: same origin is not refused by the guard`, !(same.status === 403 && same.body?.error === "forbidden"), [same.status, same.body]);
  }
  const env = baseEnv();
  const read = await call(env, "/api/auth/methods", { headers: { Origin: "https://evil.example" } });
  check("CSRF: a GET with a foreign Origin is never refused by the guard (reads are not state-changing)", !(read.status === 403 && read.body?.error === "forbidden"), [read.status, read.body]);
  const hook = await call(env, "/api/webhooks/stripe", { method: "POST", headers: { "Stripe-Signature": "t=1,v1=00", "content-type": "application/json" }, body: "{}" });
  check("CSRF: a server-to-server POST with no Origin and no Sec-Fetch-Site (Stripe) passes the guard and reaches its handler", !(hook.status === 403 && hook.body?.error === "forbidden"), [hook.status, hook.body]);
  const legacy = await call(env, "/", { method: "POST", headers: { Origin: "https://evil.example", "content-type": "application/json" }, body: "{}" });
  check("CSRF: legacy POST / is outside /api/ and uses no cookie, so the guard does not apply (documented scope)", !(legacy.status === 403 && legacy.body?.error === "forbidden"), [legacy.status]);
}

// ── Rate-limit groups (item 21) ─────────────────────────────────────────────
{
  const IP = "203.0.113.7", OTHER = "203.0.113.8", ADDR = "0x" + "ab".repeat(20);
  const env = baseEnv();
  await env.DEFI_CACHE.put("rl:/api/wallet-score:ip:" + IP, "30");
  const ipFull = await call(env, "/api/wallet-score?wallet=not-an-address", { headers: { "CF-Connecting-IP": IP } });
  const ipOther = await call(env, "/api/wallet-score?wallet=not-an-address", { headers: { "CF-Connecting-IP": OTHER } });
  check("rate limit: anonymous GET /api/wallet-score is refused at 30 per IP per minute (api.md), with Retry-After 60", ipFull.status === 429 && ipFull.headers.get("retry-after") === "60", [ipFull.status, ipFull.headers.get("retry-after")]);
  check("rate limit: the per-IP bucket is per client (another IP is not refused)", ipOther.status !== 429, ipOther.status);
  await env.DEFI_CACHE.put("rl:/api/wallet-score:addr:" + ADDR, "10");
  const addrFull = await call(env, "/api/wallet-score?wallet=" + ADDR.toUpperCase().replace("0X", "0x"), { headers: { "CF-Connecting-IP": OTHER } });
  check("rate limit: anonymous GET /api/wallet-score is refused at 10 per address per minute, whatever the address case (api.md)",
    addrFull.status === 429 && /for this address/.test(addrFull.body.error), [addrFull.status, addrFull.body]);
  const separate = await call(env, "/api/profile", { method: "POST", headers: { "CF-Connecting-IP": IP, "content-type": "application/json" }, body: "{}" });
  check("rate limit: a full wallet-score bucket does not limit another group (POST /api/profile answers its own 400)", separate.status === 400, separate.status);
  for (const p of ["/", "/profile", "/api/profile"]) {
    const e = baseEnv();
    await e.DEFI_CACHE.put("rl:" + p + ":ip:" + IP, "20");
    const r = await call(e, p, { method: "POST", headers: { "CF-Connecting-IP": IP, "content-type": "application/json" }, body: "{}" });
    check(`rate limit: POST ${p} is refused at 20 per IP per minute`, r.status === 429, r.status);
  }
}

// ── /health is liveness only (item 10) ──────────────────────────────────────
{
  const touched = [];
  const trap = (name) => new Proxy({}, { get(_, k) { touched.push(`${name}.${String(k)}`); throw new Error(`${name} must not be read by /health`); } });
  const env = { ASSETS, HEALTH_DB: trap("HEALTH_DB"), DB: trap("DB"), DEFI_CACHE: trap("DEFI_CACHE"), RELEASE_SHA: "abc123" };
  const r = await call(env, "/health");
  check("/health: 200 JSON with exactly {ok, release, bindings}, and it reads no database or KV (liveness, not readiness)",
    r.status === 200 && JSON.stringify(Object.keys(r.body).sort()) === JSON.stringify(["bindings", "ok", "release"]) && r.body.release === "abc123" && touched.length === 0,
    { status: r.status, keys: r.body && Object.keys(r.body), touched });
  const post = await call(baseEnv(), "/health", { method: "POST", headers: { Origin: HOST } });
  const head = await call(baseEnv(), "/health", { method: "HEAD" });
  check("/health: HEAD is still answered (200)", head.status === 200, head.status);
  knownGap("health-any-method", "/health: a POST is refused (405), not answered as liveness", post.status === 405, post.status);
}

// ── Legacy POST / and /profile (items 6, 7) ─────────────────────────────────
{
  const bodies = {};
  for (const p of ["/", "/profile", "/api/profile"]) {
    const r = await call(baseEnv(), p, { method: "POST", headers: { "content-type": "application/json", "CF-Connecting-IP": "198.51.100.1" }, body: JSON.stringify({}) });
    bodies[p] = [r.status, JSON.stringify(r.body)];
  }
  check("legacy POST / and POST /profile answer byte for byte as POST /api/profile (same handler)",
    bodies["/"].join() === bodies["/api/profile"].join() && bodies["/profile"].join() === bodies["/api/profile"].join() && bodies["/"][0] === 400, bodies);
}

// ── Non-GET on Worker-owned non-/api paths (items 3, 11-14) ────────────────
{
  const W = "0x" + "cd".repeat(20);
  const cases = [["POST", "/onchain/" + W], ["PUT", `/badge/${W}.svg`], ["DELETE", "/card/" + W], ["POST", "/share/" + W], ["POST", "/profile/"]];
  const html = [];
  for (const [method, p] of cases) {
    const r = await call(baseEnv(), p, { method, headers: { Origin: HOST } });
    if (r.text === "ASSETS_MARKER" || /text\/html/.test(r.headers.get("content-type") || "")) html.push(`${method} ${p} → ${r.status} site HTML`);
  }
  knownGap("non-get-fallthrough", "a non-GET on /onchain, /badge/*.svg, /card, /share or /profile/ never falls through to the site HTML", html.length === 0, html);
  const get = await call(baseEnv(), "/onchain/not-an-address");
  check("GET /onchain/{bad} is the Worker's JSON 400, not the site (Worker-owned)", get.status === 400 && /json/.test(get.headers.get("content-type") || ""), [get.status, get.headers.get("content-type")]);
}

// ── Private responses and shared caches (item 25) ───────────────────────────
{
  const env = baseEnv();
  const noCache = [];
  for (const p of ["/api/auth/me", "/api/keys", "/api/quota"]) {
    const r = await call(env, p, { headers: { Cookie: "dfs_session=s1", Authorization: "Bearer test" } });
    const cc = r.headers.get("cache-control") || "";
    if (!/no-store/.test(cc) || /public/.test(cc)) noCache.push(`${p} → ${r.status} cache-control: ${cc || "(none)"}`);
  }
  const pub = await call(env, "/api/wallet-score?wallet=not-an-address", { headers: { Authorization: "Bearer test", "CF-Connecting-IP": "198.51.100.9" } });
  check("a credentialed answer that a handler marked public becomes private (no shared cache), and varies on Cookie",
    !/public/i.test(pub.headers.get("cache-control") || "") && /private/.test(pub.headers.get("cache-control") || "") && /cookie/i.test(pub.headers.get("vary") || ""), [pub.headers.get("cache-control"), pub.headers.get("vary")]);
  const anon = await call(baseEnv(), "/api/wallet-score?wallet=not-an-address", { headers: { "CF-Connecting-IP": "198.51.100.10" } });
  check("an anonymous answer keeps the handler's own Cache-Control (public reads stay cacheable)", /public, max-age=120/.test(anon.headers.get("cache-control") || ""), anon.headers.get("cache-control"));
  const v1 = await call(baseEnv(), "/api/v1/assets");
  check("an anonymous /api/v1 read keeps its own Cache-Control (not forced private)", !/private/.test(v1.headers.get("cache-control") || ""), v1.headers.get("cache-control"));
  knownGap("private-cache-control", "every authenticated /api response is `private, no-store`, never public or unmarked", noCache.length === 0, noCache);
}

// ── HSTS and CSP (item 23) ──────────────────────────────────────────────────
{
  const W = "0x" + "ef".repeat(20);
  const missing = [];
  const want = (label, h) => { for (const k of ["strict-transport-security", "content-security-policy"]) if (!h.get(k)) missing.push(`${label}: ${k}`); };
  want("Worker JSON 404 /api/nope", (await call(baseEnv(), "/api/nope")).headers);
  want("Worker /health", (await call(baseEnv(), "/health")).headers);
  want("Worker JSON 400 /onchain", (await call(baseEnv(), "/onchain/x")).headers);
  want("Worker badge SVG", (await call(baseEnv(), `/badge/${W}.svg`)).headers);
  want("Worker CSRF 403", (await call(baseEnv(), "/api/auth/logout", { method: "POST", headers: { Origin: "https://evil.example" } })).headers);
  const unbound = await router.fetch(new Request(HOST + "/api/wallet-score"), { ASSETS }, ctx);
  want("router 503 api_not_bound", unbound.headers);
  check("HSTS and CSP are present on Worker JSON, liveness, SVG and refusal answers, and on the router's own 503", missing.length === 0, missing);
}

// ── Pages → Worker forwarding (items 16, 17, 18) ────────────────────────────
{
  const seen = [];
  const echo = { fetch: async (req) => {
    const bytes = new Uint8Array(await req.arrayBuffer());
    seen.push({ method: req.method, url: req.url, headers: Object.fromEntries(req.headers), bytes: [...bytes] });
    return new Response("{}", { headers: { "content-type": "application/json" } });
  } };
  const penv = { ASSETS, API: echo };
  const binary = new Uint8Array([0xef, 0xbb, 0xbf, 0x00, 0xff, 0xfe, 0x80, 0x0d, 0x0a, 0x22]);
  const hdrs = { Authorization: "Bearer dfs_live_" + "x".repeat(8), "X-Admin-Token": "adm", "content-type": "application/octet-stream", Cookie: "dfs_session=s1", Origin: HOST, "X-Custom": "v" };
  for (const method of ["PUT", "PATCH", "DELETE"]) {
    seen.length = 0;
    await router.fetch(new Request(HOST + "/api/keys/k1?a=1&b=%20c", { method, headers: hdrs, body: binary }), penv, ctx);
    const s = seen[0] || {};
    check(`forwarding ${method}: method, query, Authorization, X-Admin-Token, content-type, cookie, origin and a binary body (BOM, NUL, invalid UTF-8, CRLF) reach the API unchanged`,
      s.method === method && s.url === HOST + "/api/keys/k1?a=1&b=%20c" && s.headers.authorization === hdrs.Authorization && s.headers["x-admin-token"] === "adm"
      && s.headers["content-type"] === "application/octet-stream" && s.headers.cookie === "dfs_session=s1" && s.headers.origin === HOST && s.headers["x-custom"] === "v"
      && JSON.stringify(s.bytes) === JSON.stringify([...binary]), { method: s.method, url: s.url, bytes: s.bytes });
  }
  seen.length = 0;
  await router.fetch(new Request(HOST + "/api/alerts/rules", { method: "POST", headers: { Origin: HOST } }), penv, ctx);
  check("forwarding: an empty POST body stays empty (no bytes invented)", seen[0]?.method === "POST" && seen[0].bytes.length === 0, seen[0]);
  seen.length = 0;
  await router.fetch(new Request(HOST + "/api/wallet-score?wallet=0xAbC&x=%E2%9C%93&y="), penv, ctx);
  check("forwarding: a GET keeps its query string byte for byte (case, percent-encoding, empty value)", seen[0]?.url === HOST + "/api/wallet-score?wallet=0xAbC&x=%E2%9C%93&y=", seen[0]?.url);
  seen.length = 0;
  await router.fetch(new Request(HOST + "/share/0xabc?ref=a%2Bb", { method: "HEAD" }), penv, ctx);
  check("forwarding: a HEAD answered from GET (/share/*) keeps its query string", seen[0]?.method === "GET" && seen[0]?.url === HOST + "/share/0xabc?ref=a%2Bb", seen[0] && [seen[0].method, seen[0].url]);
}

// ── workers.dev is never described as staging (item 33) ─────────────────────
{
  const files = ["SECURITY.md", "README.md", ...fs.readdirSync(path.join(root, "docs")).filter((f) => f.endsWith(".md")).map((f) => "docs/" + f)];
  const bad = [];
  for (const f of files) {
    const p = path.join(root, f);
    if (!fs.existsSync(p)) continue;
    fs.readFileSync(p, "utf8").split("\n").forEach((line, i) => {
      if (/workers\.dev|\balias\b/i.test(line) && /\bstaging\b/i.test(line) && !/\b(not|never|no)\b[^.]*\bstaging\b|\bstaging\b[^.]*\b(not|never|no)\b/i.test(line)) bad.push(`${f}:${i + 1}`);
    });
  }
  check("docs never describe the workers.dev alias as staging (it is the production Worker with production bindings)", bad.length === 0, bad);
}

const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
