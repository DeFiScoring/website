// The Worker's guard for internal paths (#555), end to end through the real
// worker/index.js: its assets binding uses not_found_handling
// "single-page-application", so without the guard /SECRETS.md, /docs/… or
// /package.json would be answered with the home page and a 200. Reserved
// paths must be a real 404 (text/plain, no-store, security headers, empty
// body on HEAD) that never reaches the binding; published files, dynamic
// routes and ordinary unknown pages (the home-page fallback) are unchanged.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { D1, KV } from "./d1.mjs";
import worker from "../worker/index.js";
import { build } from "../scripts/build-site.mjs";
import { isInternalPath } from "../worker/lib/internal-paths.js";

const ORIGIN = "https://defiscoring.com";
// Outside the checkout: other suites scan it while this one builds.
const DIST = fs.mkdtempSync(path.join(os.tmpdir(), "internal-paths-"));
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const realFetch = globalThis.fetch;
globalThis.fetch = async () => new Response("{}", { headers: { "content-type": "application/json" } });

const HOME = "<html>HOME</html>";
const assetCalls = [];
// The binding as wrangler.jsonc configures it: a file it holds, else the home page with 200.
const SITE = { "/pricing/": "<html>pricing</html>", "/release.json": '{"sha":"t"}', "/assets/data/protocols.json": "[]" };
const assets = { fetch: async (req) => {
  const p = new URL(req.url).pathname;
  assetCalls.push(p);
  const body = SITE[p] ?? HOME;
  return new Response(req.method === "HEAD" ? null : body, { status: 200, headers: { "content-type": p.endsWith(".json") ? "application/json" : "text/html" } });
} };
const env = { HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new KV(), ALLOWED_ORIGINS: ORIGIN, SESSION_HMAC_KEY: "k", RELEASE_SHA: "test", ASSETS: assets };
const ctx = { waitUntil() {} };
const get = async (p, method = "GET") => {
  const r = await worker.fetch(new Request(ORIGIN + p, { method }), env, ctx);
  return { status: r.status, type: (r.headers.get("content-type") || "").split(";")[0], cache: r.headers.get("cache-control"),
    hsts: !!r.headers.get("strict-transport-security"), csp: !!r.headers.get("content-security-policy"), body: await r.text() };
};

(async () => {
  // The paths #555 names, plus encoded and dot-file spellings.
  const RESERVED = ["/SECRETS.md", "/threat_model.md", "/AUDIT.md", "/CHANGELOG.md", "/package.json", "/package-lock.json",
    "/docs/DEPLOYMENT.md", "/docs/", "/docs", "/%64ocs/x.md", "/assets/app.js.map", "/.github/workflows/pages.yml",
    "/.well-known/security.txt", "/wrangler.jsonc", "/README.md"];
  for (const method of ["GET", "HEAD"]) {
    const bad = [];
    for (const p of RESERVED) {
      assetCalls.length = 0;
      const r = await get(p, method);
      if (r.status !== 404 || r.type !== "text/plain" || !/no-store/.test(r.cache || "") || !r.hsts || !r.csp ||
          r.body.includes("HOME") || (method === "HEAD" ? r.body !== "" : r.body !== "Not found") || assetCalls.length)
        bad.push({ p, ...r, assetCalls: [...assetCalls] });
    }
    check(`${method} of ${RESERVED.length} reserved paths: 404 text/plain, no-store, security headers, ${method === "HEAD" ? "empty body" : "\"Not found\""}, never the assets binding`,
      bad.length === 0, bad.slice(0, 3));
  }

  // Unchanged: unknown pages keep the home-page fallback; published files and dynamic routes are served.
  for (const method of ["GET", "HEAD"]) for (const p of ["/no-such-page/", "/no-such-page", "/profile", "/docsx/"]) {
    const r = await get(p, method);
    check(`${method} ${p}: still the home-page fallback (200 text/html)`, r.status === 200 && r.type === "text/html" && (method === "HEAD" || r.body === HOME), r);
  }
  for (const p of ["/pricing/", "/release.json", "/assets/data/protocols.json"]) {
    const r = await get(p);
    check(`GET ${p}: served from the assets binding`, r.status === 200 && r.body === SITE[p], r);
  }
  let r = await get("/health");
  check("GET /health: still the Worker's JSON", r.status === 200 && r.type === "application/json", r);
  r = await get("/");
  check("GET /: the home page", r.status === 200 && r.body === HOME, r);

  // No file the site really publishes is caught by the guard.
  await build({ out: DIST, time: "2026-12-08T00:00:00Z" });
  const published = fs.readdirSync(DIST, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
    .map((e) => "/" + path.relative(DIST, path.join(e.parentPath ?? e.path, e.name)).split(path.sep).join("/"))
    .filter((f) => f !== "/_worker.js");   // Pages only; never in the Worker's assets
  const caught = published.filter((f) => isInternalPath(f) || (f.endsWith("/index.html") && isInternalPath(f.slice(0, -10))));
  check(`none of the ${published.length} files the build publishes (nor its page URLs) is treated as internal`,
    published.length > 1000 && caught.length === 0, caught.slice(0, 10));
  fs.rmSync(DIST, { recursive: true, force: true });

  globalThis.fetch = realFetch;
  const failed = results.filter((x) => !x.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error("HARNESS ERROR", e); fs.rmSync(DIST, { recursive: true, force: true }); process.exit(2); });
