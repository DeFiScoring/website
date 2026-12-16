#!/usr/bin/env node
// Browser performance lab baseline (#537): report-only, no budgets.
//
// For a fixed list of routes, at 1280×800 and 390×844, with complete
// fixtures and with every fixture and /api/* answering 503 ("unavailable"):
//   - loading: first contentful paint, largest contentful paint, and "ready"
//     (the first frame after the load event in which no element is
//     aria-busy="true");
//   - interactivity: total blocking time after first paint (long tasks over
//     50 ms, the lab stand-in for responsiveness), plus one measured
//     interaction where the route has one (the index sort);
//   - layout stability: cumulative layout shift, largest session window;
//   - weight: same-origin requests, transferred script and style bytes;
//   - third-party hosts each route asks for. The harness aborts every
//     third-party request, so their bytes are NOT included in the totals:
//     the report lists them by host instead.
// Plus one chart-draw timing (Chart.js and its table equivalent) on a page
// assembled from assets/, when CHARTJS_FILE points at a Chart.js UMD build.
//
// Structural checks (exit 1 on failure, independent of any timing):
//   - the chart library is requested only on routes listed as drawing a chart;
//   - every third-party host a route asks for is listed in
//     test/fixtures/perf-hosts.json, and the check catches an added host
//     (a deliberately injected script on a synthetic route);
//   - nothing here is added to the pages: measurement runs only through
//     Playwright init scripts in the test context.
//
//   node test/perf-baseline.cjs                       one run, checks only
//   node test/perf-baseline.cjs --runs 5 --json r.json --md r.md
//   SITE_DIR=dist CHARTJS_FILE=/path/chart.umd.js node test/perf-baseline.cjs …
//
// Timings depend on the runner: the report states its profile. No limit is
// set from these numbers here; budgets come after the baseline is reviewed.
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");

const arg = (name, dflt) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : dflt; };
const RUNS = Math.max(1, Number(arg("--runs", "1")) || 1);
const JSON_OUT = arg("--json", null);
const MD_OUT = arg("--md", null);
const HOSTS_FILE = path.join(__dirname, "fixtures/perf-hosts.json");

const T = H.counter();
const ok = T.check;

const ASSETS_DIR = path.join(H.SITE, "assets/fixtures/research/assets");
const assetId = (name) => {
  for (const f of fs.readdirSync(ASSETS_DIR)) {
    const d = JSON.parse(fs.readFileSync(path.join(ASSETS_DIR, f), "utf8"));
    if (d.asset && d.asset.name === name) return d.asset.asset_id;
  }
  throw new Error(`fixture asset ${name} not found under ${ASSETS_DIR}`);
};
const symbolId = (sym) => {
  for (const f of fs.readdirSync(ASSETS_DIR)) {
    const d = JSON.parse(fs.readFileSync(path.join(ASSETS_DIR, f), "utf8"));
    if (d.asset && d.asset.symbol === sym) return d.asset.asset_id;
  }
  throw new Error(`fixture symbol ${sym} not found`);
};

// The issue's route list. chart: the route draws a chart (and may load the library).
const ROUTES = [
  { key: "home", url: "/", chart: false },
  { key: "research-index", url: "/research/", chart: false, sort: "#rs-table thead button" },
  { key: "asset-detail", url: `/research/asset/?id=${assetId("Aurelia")}`, chart: false },
  { key: "comparison", url: `/research/compare/?ids=${symbolId("AUR")},${symbolId("HLC")}`, chart: false },
  { key: "watchlist", url: "/research/watchlists/", chart: false },
  { key: "dashboard-home", url: "/dashboard/", chart: true },
];
const PROFILES = [{ name: "1280px", width: 1280, height: 800 }, { name: "390px", width: 390, height: 844 }];
const STATES = ["complete", "unavailable"];
const CHART_LIB = /chart(\.umd)?(\.min)?\.js/i;

// Runs in the page before any of its scripts; reads only performance entries.
function observe() {
  const P = { lcp: null, fcp: null, windows: [], tasks: [], inter: [] };
  window.__perf = P;
  const po = (type, fn, extra) => { try { new PerformanceObserver((l) => l.getEntries().forEach(fn)).observe(Object.assign({ type, buffered: true }, extra || {})); } catch (e) { /* unsupported */ } };
  po("largest-contentful-paint", (e) => { P.lcp = e.startTime; });
  po("paint", (e) => { if (e.name === "first-contentful-paint") P.fcp = e.startTime; });
  po("longtask", (e) => { P.tasks.push([e.startTime, e.duration]); });
  po("event", (e) => { if (e.interactionId) P.inter.push(e.duration); }, { durationThreshold: 16 });
  // CLS: largest session window (gap < 1 s, window < 5 s), input-excluded.
  let cur = null;
  po("layout-shift", (e) => {
    if (e.hadRecentInput) return;
    if (cur && e.startTime - cur.last < 1000 && e.startTime - cur.first < 5000) { cur.value += e.value; cur.last = e.startTime; }
    else { cur = { first: e.startTime, last: e.startTime, value: e.value }; P.windows.push(cur); }
  });
  P.ready = null;
  const check = () => {
    if (P.ready === null && !document.querySelector('[aria-busy="true"]')) P.ready = performance.now();
    if (P.ready === null) requestAnimationFrame(check);
  };
  // Start after the load event: before it, deferred scripts have not yet had
  // the chance to mark a region busy, so "nothing busy" would mean nothing.
  window.addEventListener("load", () => requestAnimationFrame(check));
}

async function measure(browser, base, route, profile, state, { inject } = {}) {
  const { ctx, page, errors } = await H.newPage(browser, base, {
    width: profile.width, height: profile.height,
    api: state === "unavailable" ? (u, r) => r.fulfill({ status: 503, contentType: "application/json", body: '{"success":false,"error":"unavailable"}' }) : undefined,
  });
  if (state === "unavailable") await ctx.route("**/assets/fixtures/**", (r) => r.fulfill({ status: 503, contentType: "application/json", body: "{}" }));
  if (inject) await ctx.route(base + route.url, async (r) => {
    const res = await r.fetch(); const body = (await res.text()).replace("</head>", `<script src="${inject}" defer></script></head>`);
    r.fulfill({ response: res, body });
  });
  await ctx.addInitScript(observe);
  const third = new Set(); const reqs = []; let chartLib = false;
  page.on("request", (req) => {
    const u = new URL(req.url());
    if (CHART_LIB.test(u.pathname)) chartLib = true;
    if (u.origin !== base && /^https?:$/.test(u.protocol)) third.add(u.host);
  });
  page.on("requestfinished", async (req) => {
    if (new URL(req.url()).origin !== base) return;
    const s = await req.sizes().catch(() => null);
    reqs.push({ type: req.resourceType(), bytes: s ? s.responseBodySize + s.responseHeadersSize : 0 });
  });
  const t0 = Date.now();
  await page.goto(base + route.url, { waitUntil: "load" });
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.waitForFunction(() => window.__perf && window.__perf.ready !== null, null, { timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(300);
  let sortMs = null;
  if (route.sort && state === "complete") {
    sortMs = await page.evaluate(async (sel) => {
      const b = document.querySelector(sel); if (!b) return null;
      const t = performance.now(); b.click();
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return performance.now() - t;
    }, route.sort);
    await page.waitForTimeout(200);
  }
  const p = await page.evaluate(() => window.__perf);
  await ctx.close();
  const fcp = p.fcp || 0;
  const sum = (t) => reqs.filter((r) => t === "all" || r.type === t).reduce((a, r) => a + r.bytes, 0);
  return {
    route: route.key, profile: profile.name, state, wall_ms: Date.now() - t0,
    fcp_ms: p.fcp, lcp_ms: p.lcp, ready_ms: p.ready,
    tbt_ms: p.tasks.filter(([s]) => s >= fcp).reduce((a, [, d]) => a + Math.max(0, d - 50), 0),
    cls: p.windows.reduce((m, w) => Math.max(m, w.value), 0),
    interaction_ms: p.inter.length ? Math.max(...p.inter) : null, sort_ms: sortMs,
    requests: reqs.length, script_bytes: sum("script"), style_bytes: sum("stylesheet"), total_bytes: sum("all"),
    third_party_hosts: [...third].sort(), chart_lib: chartLib, page_errors: errors.length,
  };
}

// One chart with its table, on a page assembled from assets/ (no site build).
async function chartDraw(browser) {
  const file = process.env.CHARTJS_FILE;
  if (!file || !fs.existsSync(file)) return null;
  const root = path.join(__dirname, "..");
  const srv = http.createServer((req, res) => {
    const p = new URL(req.url, "http://x").pathname;
    if (p === "/") { res.writeHead(200, { "content-type": "text/html" }); return res.end('<!doctype html><html lang="en"><body><main><div style="width:800px;height:320px"><canvas id="c"></canvas></div></main></body></html>'); }
    const f = p === "/chart.js" ? file : path.join(root, p);
    if (!fs.existsSync(f)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { "content-type": "application/javascript" }); fs.createReadStream(f).pipe(res);
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const out = [];
  for (let i = 0; i < RUNS; i++) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    await page.goto(base + "/");
    for (const s of ["/chart.js", "/assets/js/state.js", "/assets/js/chart-table.js"]) await page.addScriptTag({ url: base + s });
    out.push(await page.evaluate(async () => {
      const day = 864e5, t0 = Date.UTC(2025, 11, 1);
      const rows = Array.from({ length: 365 }, (_, i) => ({ d: new Date(t0 + i * day).toISOString().slice(0, 10), v: 600 + ((i * 37) % 90) }));
      const t = performance.now();
      const c = document.getElementById("c");
      new window.Chart(c, { type: "line", data: { labels: rows.map((r) => r.d), datasets: [{ label: "Score", data: rows.map((r) => r.v) }] }, options: { animation: false, responsive: true, maintainAspectRatio: false } });
      window.DefiChartTable.attach(c, { title: "Score trend", summary: "Synthetic 365-day series.", unit: "score", asOf: t0 + 364 * day,
        columns: [{ key: "d", label: "Date", rowHeader: true }, { key: "v", label: "Score", numeric: true }], rows });
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return performance.now() - t;
    }));
    await ctx.close();
  }
  srv.close();
  return { points: 365, runs: out, chartjs_file: path.basename(file) };
}

const median = (a) => { const s = a.filter((x) => x != null).sort((x, y) => x - y); if (!s.length) return null; const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const spread = (a) => { const s = a.filter((x) => x != null); return s.length ? [Math.min(...s), Math.max(...s)] : null; };
const METRICS = ["fcp_ms", "lcp_ms", "ready_ms", "tbt_ms", "cls", "sort_ms", "requests", "script_bytes", "style_bytes", "total_bytes"];

(async () => {
  H.requireBuilt("research/index.html");
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  const server = await H.serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const listed = JSON.parse(fs.readFileSync(HOSTS_FILE, "utf8")).hosts;
  const samples = [];
  try {
    for (let i = 0; i < RUNS; i++)
      for (const route of ROUTES) for (const profile of PROFILES) for (const state of STATES)
        samples.push(await measure(browser, base, route, profile, state));

    // Structural checks on every sample.
    for (const route of ROUTES) {
      const mine = samples.filter((s) => s.route === route.key);
      const loads = mine.some((s) => s.chart_lib);
      ok(`${route.key}: the chart library is ${route.chart ? "allowed (route draws a chart)" : "not requested"}`, route.chart || !loads, mine.filter((s) => s.chart_lib).map((s) => `${s.profile}/${s.state}`));
      const hosts = [...new Set(mine.flatMap((s) => s.third_party_hosts))].sort();
      const unlisted = hosts.filter((h) => !(listed[route.key] || []).includes(h));
      ok(`${route.key}: every third-party host it asks for is listed in test/fixtures/perf-hosts.json`, unlisted.length === 0, unlisted);
      const stale = (listed[route.key] || []).filter((h) => !hosts.includes(h));
      ok(`${route.key}: no listed host is unused (the list stays exact)`, stale.length === 0, stale);
      ok(`${route.key}: every sample loaded without a page error`, mine.every((s) => s.page_errors === 0), mine.filter((s) => s.page_errors).map((s) => `${s.profile}/${s.state}`));
      ok(`${route.key}: every sample recorded first paint, ready and weight`, mine.every((s) => s.fcp_ms != null && s.ready_ms != null && s.requests > 0),
        mine.filter((s) => !(s.fcp_ms != null && s.ready_ms != null && s.requests > 0)).map((s) => `${s.profile}/${s.state}`));
    }
    // Regression fixture: an added third-party script must be caught.
    const evil = await measure(browser, base, ROUTES[1], PROFILES[0], "complete", { inject: "https://heavy.example.invalid/bundle.js" });
    ok("regression fixture: an injected third-party script is reported as an unlisted host", evil.third_party_hosts.includes("heavy.example.invalid") && !(listed["research-index"] || []).includes("heavy.example.invalid"), evil.third_party_hosts);
    ok("measurement adds nothing to the built pages (no page references this tool)", !fs.readFileSync(path.join(H.SITE, "research/index.html"), "utf8").includes("__perf"));

    const chart = await chartDraw(browser);
    const runId = H.runIdentity(browser, { runs: RUNS });
    const summary = [];
    for (const route of ROUTES) for (const profile of PROFILES) for (const state of STATES) {
      const s = samples.filter((x) => x.route === route.key && x.profile === profile.name && x.state === state);
      const row = { route: route.key, url: route.url, profile: profile.name, state, runs: s.length, third_party_hosts: s[0].third_party_hosts, chart_lib: s.some((x) => x.chart_lib) };
      for (const m of METRICS) row[m] = { median: median(s.map((x) => x[m])), range: spread(s.map((x) => x[m])) };
      summary.push(row);
    }
    const runner = { os: `${os.type()} ${os.release()}`, cpus: os.cpus().length, cpu_model: (os.cpus()[0] || {}).model, mem_gb: Math.round(os.totalmem() / 2 ** 30), node: process.version, throttling: "none", network: "loopback static server; third-party requests aborted" };
    const report = { generated_at: new Date().toISOString(), run: runId, runner, runs: RUNS, summary, chart_draw: chart && { ...chart, median_ms: median(chart.runs), range_ms: spread(chart.runs) }, samples };
    if (JSON_OUT) fs.writeFileSync(JSON_OUT, JSON.stringify(report, null, 2) + "\n");
    if (MD_OUT) fs.writeFileSync(MD_OUT, markdown(report));
    console.log(`perf: ${samples.length} samples, ${RUNS} run(s) per route × profile × state`);
  } finally {
    await browser.close(); server.close();
  }
  console.log(`\n${T.passed}/${T.passed + T.failed} passed`);
  process.exit(T.failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

function markdown(r) {
  const f = (v, d = 0) => (v == null ? "–" : Number(v).toFixed(d));
  const kb = (v) => (v == null ? "–" : (v / 1024).toFixed(1));
  const mr = (x, d = 0, k) => x.median == null ? "–" : `${k ? kb(x.median) : f(x.median, d)} (${k ? kb(x.range[0]) : f(x.range[0], d)}–${k ? kb(x.range[1]) : f(x.range[1], d)})`;
  let s = `| Route | Profile | State | FCP ms | LCP ms | Ready ms | TBT ms | CLS | Sort ms | Requests | Script KiB | Style KiB | Total KiB | Third-party hosts asked for (aborted, not counted) |\n|---|---|---|---|---|---|---|---|---|---|---|---|---|---|\n`;
  for (const x of r.summary) s += `| ${x.route} | ${x.profile} | ${x.state} | ${mr(x.fcp_ms)} | ${mr(x.lcp_ms)} | ${mr(x.ready_ms)} | ${mr(x.tbt_ms)} | ${mr(x.cls, 3)} | ${mr(x.sort_ms, 1)} | ${mr(x.requests)} | ${mr(x.script_bytes, 0, 1)} | ${mr(x.style_bytes, 0, 1)} | ${mr(x.total_bytes, 0, 1)} | ${x.third_party_hosts.join(", ") || "none"}${x.chart_lib ? " (chart library)" : ""} |\n`;
  return s;
}
