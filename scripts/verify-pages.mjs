#!/usr/bin/env node
// Verify a Cloudflare Pages deployment of the static site.
//
//   node scripts/verify-pages.mjs --base <deployment url> --sha <commit> --api unbound|bound
//
// `--api unbound` is a preview: dynamic routes must answer 503 api_not_bound,
// which is the proof the preview cannot reach production. `--api bound` is a
// deployment with the service binding to the API Worker: /health must be the
// live Worker.
//
// Every check is named, bounded and retried only on transient errors; the
// release check re-polls within a window because a fresh deployment can take
// a moment to answer from every edge.
import fs from "node:fs";

const arg = (k, d = "") => { const i = process.argv.indexOf(k); return i > -1 ? process.argv[i + 1] : d; };
const BASE = arg("--base").replace(/\/+$/, ""), SHA = arg("--sha"), API = arg("--api", "unbound");
if (!BASE || !["bound", "unbound"].includes(API)) {
  console.error("usage: verify-pages.mjs --base <url> --sha <commit> --api unbound|bound"); process.exit(2);
}

async function get(path, { tries = 4 } = {}) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(BASE + path, { redirect: "manual", signal: AbortSignal.timeout(10000) });
      if (res.status >= 500 && res.status !== 503 && i < tries - 1) { last = new Error(`HTTP ${res.status}`); }
      else return { res, body: await res.text() };
    } catch (e) { last = e; }
    await new Promise((r) => setTimeout(r, 2000 * (i + 1)));
  }
  throw new Error(`no answer after ${tries} attempts: ${last && last.message}`);
}
const mime = (r) => (r.res.headers.get("content-type") || "").split(";")[0];
const expect = (cond, msg) => { if (!cond) throw new Error(msg); };

const CHECKS = [
  ["release", "release.json names the commit that was deployed", async () => {
    let j = {};
    for (let i = 0; i < 6; i++) {
      const r = await get("/release.json");
      expect(r.res.status === 200 && mime(r) === "application/json", `expected 200 JSON, got ${r.res.status} ${mime(r)}`);
      j = JSON.parse(r.body);
      if (!SHA || j.sha === SHA) return j.sha ? j.sha.slice(0, 7) : "no sha recorded";
      await new Promise((res) => setTimeout(res, 5000));
    }
    throw new Error(`release.json reports ${JSON.stringify(j.sha)}, expected ${SHA}`);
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
  ["internal-files", "internal files are not published", async () => {
    const leaked = [];
    for (const p of ["/SECRETS.md", "/threat_model.md", "/docs/DEPLOYMENT.md", "/package.json"]) {
      const r = await get(p);
      // On Pages an unknown path is the 404 page; anything else is a leak.
      if (r.res.status === 200 && !/<html/i.test(r.body)) leaked.push(p);
    }
    expect(!leaked.length, `published: ${leaked.join(", ")}`);
    return "none published";
  }],
  ["api", API === "unbound" ? "dynamic routes are isolated (503 api_not_bound)" : "dynamic routes reach the API Worker", async () => {
    const r = await get("/health");
    if (API === "unbound") {
      expect(r.res.status === 503, `expected 503, got ${r.res.status} — this preview may be reaching an API`);
      expect(JSON.parse(r.body).error === "api_not_bound", `unexpected body: ${r.body.slice(0, 120)}`);
      return "503 api_not_bound";
    }
    expect(r.res.status === 200 && JSON.parse(r.body).ok === true, `expected /health ok:true, got ${r.res.status} ${r.body.slice(0, 120)}`);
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
    ok ? `## ✅ Pages deployment verified` : `## ❌ Pages deployment published, but verification FAILED`,
    "", `\`${BASE}\`` + (SHA ? ` · commit \`${SHA.slice(0, 7)}\`` : "") + ` · API ${API}`, "",
    "| Check | Asserts | Result |", "|---|---|---|",
    ...results.map((r) => `| \`${r.name}\` | ${r.what} | ${r.ok ? "✅" : "❌"} ${String(r.detail).replace(/\\/g, "\\\\").replace(/\|/g, "\\|")} |`),
    "",
  ].join("\n"));
}
process.exit(ok ? 0 : 1);
