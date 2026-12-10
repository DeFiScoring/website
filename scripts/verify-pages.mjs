#!/usr/bin/env node
// Verify a Cloudflare Pages deployment of the static site. Read-only: every
// request is a GET or HEAD, so it is safe against production.
//
//   node scripts/verify-pages.mjs --base <url> --sha <40-hex> --api unbound|bound
//        (--project <pages project> | --local) [--deadline <seconds>]
//
// --sha       required: the build revision (release.json `sha`). A deployment
//             that does not report exactly this revision fails.
// --project   the base must be a pages.dev host of this project: the
//             production alias <project>.pages.dev, an immutable deployment
//             <8 hex>.<project>.pages.dev, or a preview alias pr-<n>.<project>.pages.dev.
// --local     instead of --project: allow http://127.0.0.1 / localhost only
//             (wrangler pages dev rehearsals and the test suite).
// --api       `unbound`: every dynamic route answers 503 api_not_bound, the
//             proof a preview cannot reach production. `bound`: /health is
//             the live API Worker.
// --deadline  overall budget in seconds (default 180). Transient answers
//             (network errors, 5xx other than the expected api_not_bound 503)
//             and a release.json that has not caught up are re-polled until
//             the deadline, then fail.
//
// Exit: 0 verified, 1 verification failed, 2 usage or refused target.
import fs from "node:fs";
import { targetProblem } from "./verify-pages-target.mjs";

const argv = process.argv.slice(2);
const arg = (k, d = "") => { const i = argv.indexOf(k); return i > -1 ? argv[i + 1] ?? "" : d; };
const flag = (k) => argv.includes(k);
const usage = (msg) => {
  console.error(`verify-pages: ${msg}\nusage: verify-pages.mjs --base <url> --sha <40-hex> --api unbound|bound (--project <name> | --local) [--deadline <s>]`);
  process.exit(2);
};

const BASE = arg("--base").replace(/\/+$/, ""), SHA = arg("--sha"), API = arg("--api", "unbound");
const PROJECT = arg("--project"), LOCAL = flag("--local");
const DEADLINE_S = Number(arg("--deadline", "180"));
if (!BASE) usage("--base is required");
if (!/^[0-9a-f]{40}$/.test(SHA)) usage(`--sha must be the full 40-hex build revision, got ${JSON.stringify(SHA)}`);
if (!["bound", "unbound"].includes(API)) usage("--api must be unbound or bound");
if (!(DEADLINE_S > 0)) usage("--deadline must be a positive number of seconds");
if (!!PROJECT === LOCAL) usage("give exactly one of --project <name> or --local");

const refused = targetProblem(BASE, { project: PROJECT, local: LOCAL });
if (refused) usage(`refusing target: ${refused}`);

const T_END = Date.now() + DEADLINE_S * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const left = () => T_END - Date.now();

// GET (or HEAD) until `final(res, body)` accepts the answer as meaningful, or
// the deadline passes. Network errors and unexpected 5xx are transient.
async function get(path, { method = "GET", final = (res) => res.status < 500 } = {}) {
  let last = "no attempt", wait = 250;
  while (left() > 0) {
    try {
      const res = await fetch(BASE + path, { method, redirect: "manual", signal: AbortSignal.timeout(Math.min(10000, Math.max(1000, left()))) });
      const body = method === "HEAD" ? "" : await res.text();
      if (final(res, body)) return { res, body };
      last = `HTTP ${res.status}`;
    } catch (e) { last = e.message; }
    if (left() <= 0) break;
    await sleep(Math.min(wait, Math.max(0, left())));
    wait = Math.min(wait * 2, 8000);
  }
  throw new Error(`${method} ${path}: no settled answer before the ${DEADLINE_S}s deadline (last: ${last})`);
}
const mime = (r) => (r.res.headers.get("content-type") || "").split(";")[0];
const expect = (cond, msg) => { if (!cond) throw new Error(msg); };
const json = (s) => { try { return JSON.parse(s); } catch { return null; } };
const notBound = (res, body) => res.status === 503 && json(body)?.error === "api_not_bound";

// Internal paths that must be a real 404 — not a 200 HTML fallback.
const INTERNAL = ["/SECRETS.md", "/threat_model.md", "/AUDIT.md", "/CHANGELOG.md", "/README.md", "/package.json",
  "/package-lock.json", "/wrangler.jsonc", "/_config.yml", "/docs/DEPLOYMENT.md", "/scripts/build-site.mjs",
  "/functions-src/pages-router.js", "/worker/index.js", "/migrations/", "/test/run.mjs", "/.github/workflows/pages.yml"];
// Representative dynamic routes, one per API prefix the Pages router forwards.
const DYNAMIC = [["GET", "/health"], ["GET", "/api/v1/status"], ["GET", "/onchain/verify-pages"],
  ["GET", "/badge/0x0000000000000000000000000000000000000000.svg"], ["HEAD", "/card/verify-pages"], ["GET", "/share/verify-pages"]];

const CHECKS = [
  ["release", "release.json names exactly the build revision", async () => {
    let seen = null;
    const r = await get("/release.json", {
      final: (res, body) => {
        if (res.status >= 500) return false;
        if (res.status !== 200) return true;
        seen = json(body)?.sha ?? null;
        return seen === SHA;   // an edge still serving the previous release is re-polled
      },
    }).catch((e) => { throw new Error(seen ? `release.json reports ${seen}, expected ${SHA} (${e.message})` : e.message); });
    expect(r.res.status === 200 && mime(r) === "application/json", `expected 200 JSON, got ${r.res.status} ${mime(r)}`);
    const j = json(r.body);
    return j.head_sha ? `${SHA.slice(0, 12)} (PR head ${j.head_sha.slice(0, 7)})` : SHA.slice(0, 12);
  }],
  ["home", "/ is the DeFi Scoring home page", async () => {
    const r = await get("/");
    expect(r.res.status === 200 && mime(r) === "text/html", `expected 200 HTML, got ${r.res.status} ${mime(r)}`);
    expect(/<title>[^<]*DeFi Scoring/i.test(r.body), "<title> does not name DeFi Scoring");
    return "200 html";
  }],
  ["headers", "static pages carry the security headers", async () => {
    const h = (await get("/pricing/")).res.headers;
    const missing = ["strict-transport-security", "content-security-policy", "x-frame-options", "x-content-type-options"]
      .filter((k) => !h.get(k));
    expect(!missing.length, `missing: ${missing.join(", ")}`);
    return "HSTS, CSP, XFO, nosniff";
  }],
  ["dashboard-noindex", "dashboard pages are noindex", async () => {
    const r = await get("/dashboard/score/");
    expect(r.res.status === 200, `HTTP ${r.res.status}`);
    expect(/<meta name="robots" content="noindex, nofollow">/.test(r.body), "no noindex meta");
    return "noindex";
  }],
  ["badge-page", "/badge/ is the embed page, not the badge handler", async () => {
    const r = await get("/badge/");
    expect(r.res.status === 200 && mime(r) === "text/html", `expected 200 HTML, got ${r.res.status} ${mime(r)}`);
    return "200 html";
  }],
  ["not-found", "an unknown page is a real 404", async () => {
    const r = await get("/this-page-does-not-exist/");
    expect(r.res.status === 404, `expected 404, got ${r.res.status}`);
    return "404";
  }],
  ["internal-files", "internal paths answer 404", async () => {
    const wrong = [];
    for (const p of INTERNAL) {
      const r = await get(p);
      if (r.res.status !== 404) wrong.push(`${p} → ${r.res.status}`);
    }
    // Pages never serves the advanced-mode worker as an asset; what it answers
    // instead differs (Wrangler's local dev returns 502), so any non-2xx passes.
    const w = await get("/_worker.js", { final: () => true });
    if (w.res.status < 300 || /export\s*\{|addEventListener\(|export default/.test(w.body)) wrong.push(`/_worker.js → ${w.res.status} (worker source served)`);
    expect(!wrong.length, wrong.join(", "));
    return `${INTERNAL.length} paths 404; worker source not served`;
  }],
  ["api", API === "unbound" ? "every dynamic route is isolated (503 api_not_bound)" : "dynamic routes reach the API Worker", async () => {
    if (API === "unbound") {
      const wrong = [];
      for (const [method, p] of DYNAMIC) {
        // A 503 that is not api_not_bound is an edge error: transient.
        const r = await get(p, { method, final: (res, body) => res.status < 500 || notBound(res, body) || (method === "HEAD" && res.status === 503) });
        const ok = r.res.status === 503 && (method === "HEAD" || json(r.body)?.error === "api_not_bound");
        if (!ok) wrong.push(`${method} ${p} → ${r.res.status} ${r.body.slice(0, 60)}`);
      }
      expect(!wrong.length, `this deployment may be reaching an API: ${wrong.join("; ")}`);
      return `${DYNAMIC.length} routes 503 api_not_bound`;
    }
    const r = await get("/health", { final: (res, body) => res.status < 500 || notBound(res, body) });
    expect(!notBound(r.res, r.body), "/health answered 503 api_not_bound: this deployment has no API binding");
    expect(r.res.status === 200 && json(r.body)?.ok === true, `expected /health ok:true, got ${r.res.status} ${r.body.slice(0, 120)}`);
    const d = await get("/api/v1/status");
    expect(!notBound(d.res, d.body), "/api/v1/status answered api_not_bound on a bound deployment");
    return "API Worker answers";
  }],
];

const results = [];
for (const [name, what, run] of CHECKS) {
  try { results.push({ name, what, ok: true, detail: await run() }); }
  catch (e) { results.push({ name, what, ok: false, detail: e.message }); }
}
for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name}: ${r.detail}`);
const ok = results.every((r) => r.ok);
if (process.env.GITHUB_STEP_SUMMARY) {
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, [
    ok ? `## ✅ Pages deployment verified` : `## ❌ Verification FAILED (the deployment was uploaded; it did not pass)`,
    "", `\`${BASE}\` · revision \`${SHA.slice(0, 12)}\` · API ${API}`, "",
    "| Check | Asserts | Result |", "|---|---|---|",
    ...results.map((r) => `| \`${r.name}\` | ${r.what} | ${r.ok ? "✅" : "❌"} ${String(r.detail).replace(/\\/g, "\\\\").replace(/\|/g, "\\|")} |`),
    "",
  ].join("\n"));
}
process.exit(ok ? 0 : 1);
