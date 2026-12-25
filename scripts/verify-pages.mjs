#!/usr/bin/env node
// Verify a Cloudflare Pages deployment of the static site. Read-only: every
// request is a GET or HEAD, so it is safe against production.
//
//   node scripts/verify-pages.mjs --base <url> --sha <40-hex> --api unbound|bound
//        (--project <pages project> | --local) [--worker-sha <40-hex>] [--deadline <seconds>]
//
// --sha       required: the build revision (release.json `sha`). A deployment
//             that does not report exactly this revision fails.
// --project   the base must be a pages.dev host of this project: the
//             production alias <project>.pages.dev, an immutable deployment
//             <8 hex>.<project>.pages.dev, or a preview alias pr-<n>.<project>.pages.dev.
// --local     instead of --project: allow http://127.0.0.1 / localhost only
//             (wrangler pages dev rehearsals and the test suite).
// --api       `unbound`: every dynamic route answers the Pages router's own
//             refusal (503 application/json, no-store, error api_not_bound),
//             the proof a preview cannot reach production. `bound`: /health
//             is the API Worker at the expected revision, /api/auth/methods
//             is its JSON answer, not a page, and the badge (GET and HEAD),
//             onchain, card and share routes each give the Worker's own
//             answer (WORKER_ROUTES), never a page, a redirect or an error.
// --worker-sha  with `--api bound`: the revision /health must report as
//             `release`. Defaults to --sha: the site and the Worker are
//             expected to be the same commit unless the caller says otherwise.
// --deadline  overall budget in seconds (default 180). Transient answers
//             (network errors, 5xx other than the expected api_not_bound 503)
//             and a release.json (or, bound, a Worker release) that has not
//             caught up are re-polled until the deadline, then fail. So is
//             the host's own 404 page, served while a new deployment is not
//             routed yet (notRouted below). A release.json that answers 404
//             in any other way is re-polled for the first half of the deadline.
//
// Exit: 0 verified, 1 verification failed, 2 usage or refused target.
import fs from "node:fs";
import { targetProblem } from "./verify-pages-target.mjs";

const argv = process.argv.slice(2);
const arg = (k, d = "") => { const i = argv.indexOf(k); return i > -1 ? argv[i + 1] ?? "" : d; };
const flag = (k) => argv.includes(k);
const usage = (msg) => {
  console.error(`verify-pages: ${msg}\nusage: verify-pages.mjs --base <url> --sha <40-hex> --api unbound|bound (--project <name> | --local) [--worker-sha <40-hex>] [--deadline <s>]`);
  process.exit(2);
};

const BASE = arg("--base").replace(/\/+$/, ""), SHA = arg("--sha"), API = arg("--api", "unbound");
const PROJECT = arg("--project"), LOCAL = flag("--local");
const WORKER_SHA = arg("--worker-sha", SHA);
const DEADLINE_S = Number(arg("--deadline", "180"));
if (!BASE) usage("--base is required");
if (!/^[0-9a-f]{40}$/.test(SHA)) usage(`--sha must be the full 40-hex build revision, got ${JSON.stringify(SHA)}`);
if (!["bound", "unbound"].includes(API)) usage("--api must be unbound or bound");
if (!/^[0-9a-f]{40}$/.test(WORKER_SHA)) usage(`--worker-sha must be the full 40-hex Worker revision, got ${JSON.stringify(WORKER_SHA)}`);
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
      if (notRouted(res)) last = `HTTP 404 ${mime({ res })} without the site's headers: the host's own page, this deployment is not routed yet`;
      else if (final(res, body)) return { res, body };
      else last = `HTTP ${res.status} ${mime({ res })}`.trim();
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
// The Pages router puts the security headers on every answer it gives, 404s
// included. A 404 page without them is the host's own: *.pages.dev serves one
// on every path until a new deployment is routed (run 51437847411 read it ten
// seconds after the upload). It says nothing about the deployment, so it can
// neither fail a check nor pass one that expects a 404.
const notRouted = (res) => res.status === 404 && mime({ res }) === "text/html" && !res.headers.get("content-security-policy");
const notBound = (res, body) => res.status === 503 && json(body)?.error === "api_not_bound";
const noStore = (res) => /\bno-store\b/i.test(res.headers.get("cache-control") || "");
// The Pages router's own refusal, as far as headers can show it (a HEAD
// answer has no body): functions-src/pages-router.js notBound().
const routerRefusal = (res) => res.status === 503 && mime({ res }) === "application/json" && noStore(res);

// Internal paths that must be a real 404 — not a 200 HTML fallback.
const INTERNAL = ["/SECRETS.md", "/threat_model.md", "/AUDIT.md", "/CHANGELOG.md", "/README.md", "/package.json",
  "/package-lock.json", "/wrangler.jsonc", "/_config.yml", "/docs/DEPLOYMENT.md", "/scripts/build-site.mjs",
  "/functions-src/pages-router.js", "/worker/index.js", "/migrations/", "/test/run.mjs", "/.github/workflows/pages.yml",
  "/_changelog/598-changelog-notes.md"];
// Representative dynamic routes, one per API prefix the Pages router forwards.
// Each is a path worker/index.js routes itself (test/pages-pipeline.mjs runs
// them through the real Worker and fails if one lands on its static fallback).
const DYNAMIC = [["GET", "/health"], ["GET", "/api/auth/methods"], ["GET", "/onchain/verify-pages"],
  ["GET", "/badge/0x0000000000000000000000000000000000000000.svg"], ["HEAD", "/card/verify-pages"], ["GET", "/share/verify-pages"]];

// Bound: what the API Worker itself answers on each read-only route, so a
// page, a redirect or an error served in its place fails (#552). These are
// the handlers' own answers (worker/handlers/badge.js, share-card.js, and
// handleOnchain in worker/handlers/onchain.js), the same as docs/pages-smoke-matrix.json
// states for pages_bound. A name that is not an address asks the onchain and
// card handlers for their validation answer: no scan, no third-party call.
// The share page has no such answer (its refusal is a 404 text/plain), so it
// is asked for the zero address, one stored-score read like the badge.
const ZERO = "0x0000000000000000000000000000000000000000";
const SVG_ROOT = /^\s*(<\?xml[^>]*\?>\s*)?<svg[\s>]/;
const WORKER_ROUTES = [
  ["GET", `/badge/${ZERO}.svg`, 200, "image/svg+xml", (body) =>
    !SVG_ROOT.test(body) ? "the root element is not <svg>" : !/aria-label="[^"]+"/.test(body) ? "the svg has no aria-label" : null],
  // The Pages router answers HEAD on the badge as a body-less GET.
  ["HEAD", `/badge/${ZERO}.svg`, 200, "image/svg+xml", null],
  ["GET", "/onchain/verify-pages", 400, "application/json", (body) =>
    json(body)?.error === "Invalid wallet address" ? null : `error is not "Invalid wallet address"`],
  ["GET", "/card/verify-pages", 400, "image/svg+xml", (body) => SVG_ROOT.test(body) ? null : "the root element is not <svg>"],
  ["GET", `/share/${ZERO}`, 200, "text/html", (body) =>
    body.includes(`/card/${ZERO}.svg`) ? null : `the page does not link the card /card/${ZERO}.svg`],
];

const CHECKS = [
  ["release", "release.json names exactly the build revision", async () => {
    let seen = null;
    const r = await get("/release.json", {
      final: (res, body) => {
        if (res.status >= 500) return false;
        if (res.status === 404) return left() < DEADLINE_S * 500;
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
  ["headers", "the pricing page is served, with the security headers", async () => {
    // Headers on an error page prove nothing about the pages people read.
    const r = await get("/pricing/"), h = r.res.headers;
    expect(r.res.status === 200 && mime(r) === "text/html", `expected /pricing/ 200 HTML, got ${r.res.status} ${mime(r)}`);
    expect(/<title>[^<]*Pricing/i.test(r.body), "/pricing/ <title> does not name Pricing: another page answered");
    const missing = ["strict-transport-security", "content-security-policy", "x-frame-options", "x-content-type-options"]
      .filter((k) => !h.get(k));
    expect(!missing.length, `missing: ${missing.join(", ")}`);
    return "HSTS, CSP, XFO, nosniff";
  }],
  ["dashboard-noindex", "dashboard pages are noindex", async () => {
    const r = await get("/dashboard/score/");
    expect(r.res.status === 200 && mime(r) === "text/html", `expected 200 HTML, got ${r.res.status} ${mime(r)}`);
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
    expect(r.res.status === 404 && mime(r) === "text/html", `expected 404 HTML, got ${r.res.status} ${mime(r)}`);
    return "404 html";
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
    if (w.res.status < 300) wrong.push(`/_worker.js → ${w.res.status} (worker source served)`);
    expect(!wrong.length, wrong.join(", "));
    return `${INTERNAL.length} paths 404; worker source not served`;
  }],
  ["api", API === "unbound" ? "every dynamic route is isolated (503 api_not_bound)" : "the API Worker answers, at the expected revision", async () => {
    if (API === "unbound") {
      const wrong = [];
      for (const [method, p] of DYNAMIC) {
        if (method === "HEAD") {
          // A HEAD answer carries no body to read api_not_bound from. Only the
          // router's own refusal headers settle it; any other 503 is an edge
          // error and transient, as for GET. The GET below is the body proof.
          const h = await get(p, { method, final: (res) => res.status < 500 || routerRefusal(res) });
          if (!routerRefusal(h.res)) { wrong.push(`HEAD ${p} → ${h.res.status} ${mime(h)}`); continue; }
        }
        // A 503 that is not api_not_bound is an edge error: transient. The
        // body alone is not the refusal: the router answers it as JSON that
        // no cache may keep, as for the HEAD row.
        const r = await get(p, { final: (res, body) => res.status < 500 || notBound(res, body) });
        if (!notBound(r.res, r.body)) wrong.push(`GET ${p} → ${r.res.status} ${r.body.slice(0, 60)}`);
        else if (!routerRefusal(r.res)) {
          wrong.push(`GET ${p} → 503 api_not_bound as ${mime(r) || "no content-type"}, cache-control: ${r.res.headers.get("cache-control") || "none"} ` +
            "(the router's refusal is application/json, no-store)");
        }
      }
      expect(!wrong.length, `this deployment may be reaching an API: ${wrong.join("; ")}`);
      return `${DYNAMIC.length} routes 503 api_not_bound`;
    }
    let seen;
    const r = await get("/health", {
      final: (res, body) => {
        if (notBound(res, body)) return true;
        if (res.status >= 500) return false;
        const j = json(body);
        if (res.status !== 200 || j?.ok !== true) return true;
        seen = j.release ?? null;
        return seen === WORKER_SHA;   // a Worker still on its previous release is re-polled
      },
    }).catch((e) => { throw new Error(seen !== undefined ? `/health reports Worker release ${seen}, expected ${WORKER_SHA} (${e.message})` : e.message); });
    expect(!notBound(r.res, r.body), "/health answered 503 api_not_bound: this deployment has no API binding");
    expect(r.res.status === 200 && mime(r) === "application/json" && json(r.body)?.ok === true,
      `expected /health 200 JSON ok:true, got ${r.res.status} ${mime(r)} ${r.body.slice(0, 120)}`);
    // A read the Worker routes itself. /health alone is one exact path; this
    // shows the /api/ prefix reaches the Worker and is not answered by a page.
    const m = await get("/api/auth/methods", { final: (res, body) => res.status < 500 || notBound(res, body) });
    expect(!notBound(m.res, m.body), "/api/auth/methods answered api_not_bound on a bound deployment");
    expect(m.res.status === 200 && mime(m) === "application/json", `expected /api/auth/methods 200 JSON, got ${m.res.status} ${mime(m)}`);
    // Presence and type only: email and google are false on a host that is
    // not the configured API origin, which a pages.dev host is not.
    const methods = json(m.body), absent = ["wallet", "email", "google"].filter((k) => typeof methods?.[k] !== "boolean");
    expect(!absent.length, `/api/auth/methods has no boolean ${absent.join(", ")}: not the API Worker's answer`);
    expect(methods.wallet === true, "/api/auth/methods wallet must be true: not the API Worker's answer");
    expect(noStore(m.res), `/api/auth/methods is not no-store (cache-control: ${m.res.headers.get("cache-control") || "none"})`);
    // The other Worker routes, each on the Worker's own answer. Every one is
    // read; a wrong one is named with what answered.
    const wrong = [];
    for (const [method, p, status, type, body] of WORKER_ROUTES) {
      let w;
      try { w = await get(p, { method, final: (res, b) => res.status < 500 || notBound(res, b) }); }
      catch (e) { wrong.push(e.message); continue; }
      if (notBound(w.res, w.body)) { wrong.push(`${method} ${p} → 503 api_not_bound`); continue; }
      if (w.res.status !== status || mime(w) !== type) {
        wrong.push(`${method} ${p} → ${w.res.status} ${mime(w) || "no content-type"}, expected ${status} ${type}` +
          (w.res.status >= 300 && w.res.status < 400 ? ` (redirect to ${w.res.headers.get("location") || "nowhere"})` : ""));
        continue;
      }
      const problem = body && body(w.body);
      if (problem) wrong.push(`${method} ${p} → ${status} ${type}, but ${problem}: ${w.body.replace(/\s+/g, " ").slice(0, 60)}`);
    }
    expect(!wrong.length, `not the API Worker's answer: ${wrong.join("; ")}`);
    return `API Worker ${WORKER_SHA.slice(0, 12)} answers /health and /api/auth/methods, ` +
      `and ${WORKER_ROUTES.length} badge, onchain, card and share reads`;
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
