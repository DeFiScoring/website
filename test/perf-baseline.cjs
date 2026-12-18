#!/usr/bin/env node
// Browser performance lab baseline and budgets (#537).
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
//   node test/perf-baseline.cjs --runs 5 --propose-budgets b.json
//   SITE_DIR=dist CHARTJS_FILE=/path/chart.umd.js node test/perf-baseline.cjs …
//
// Budgets (test/fixtures/perf-budgets.json, rules in docs/validation/perf-budgets.md):
//   - weight and request counts per route × profile × state, set from a
//     measured baseline plus a stated tolerance (they are deterministic for a
//     given build, so any growth is real);
//   - layout shift per cell, from the measured worst run, never above 0.1
//     unless the measured value already was;
//   - unthrottled profiles: timings (FCP, LCP, TBT) against the published
//     "good" thresholds, not against this runner's numbers;
//   - the throttled mobile profile (390px-slow4g-cpu4x, Lighthouse's mobile
//     preset): per-cell FCP, LCP, ready and TBT budgets from a measured run.
// While the file's status is "proposed" a breach prints WARN and does not fail;
// the owner sets "approved" to enforce it. A profile listed in the file's
// proposed_profiles stays report-only even when the file is approved.
//   --profiles a,b   measure only these profiles (e.g. 390px-slow4g-cpu4x). Always enforced: every measured cell
// has a budget, and a heavy same-origin script injected into the index must
// breach it (the evaluator is tested on every run).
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
const BUDGETS_FILE = path.join(__dirname, "fixtures/perf-budgets.json");
const PROPOSE_OUT = arg("--propose-budgets", null);
const HEAVY_BYTES = 160 * 1024; // regression fixture: a script larger than any route's tolerance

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
// The throttled profile is Lighthouse's mobile preset ("Slow 4G" packet-level
// network, 4x CPU slowdown) at the 390px viewport, applied over the Chrome
// DevTools Protocol before navigation. Throttling changes timings, not bytes.
const SLOW_4G = { latency: 562.5, download_kbps: 1474.56, upload_kbps: 675 };
const PROFILES = [
  { name: "1280px", width: 1280, height: 800 },
  { name: "390px", width: 390, height: 844 },
  { name: "390px-slow4g-cpu4x", width: 390, height: 844, throttle: { cpu: 4, ...SLOW_4G } },
];
const ONLY = arg("--profiles", null); // comma-separated profile names, for a partial run
const RUN_PROFILES = ONLY ? PROFILES.filter((p) => ONLY.split(",").includes(p.name)) : PROFILES;
if (ONLY && RUN_PROFILES.length !== ONLY.split(",").length) { console.error(`unknown profile in --profiles ${ONLY}; known: ${PROFILES.map((p) => p.name).join(", ")}`); process.exit(2); }
async function throttle(ctx, page, t) {
  const cdp = await ctx.newCDPSession(page);
  await cdp.send("Network.enable");
  await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: t.latency,
    downloadThroughput: (t.download_kbps * 1024) / 8, uploadThroughput: (t.upload_kbps * 1024) / 8 });
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: t.cpu });
}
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

async function measure(browser, base, route, profile, state, { inject, heavy } = {}) {
  const { ctx, page, errors } = await H.newPage(browser, base, {
    width: profile.width, height: profile.height,
    api: state === "unavailable" ? (u, r) => r.fulfill({ status: 503, contentType: "application/json", body: '{"success":false,"error":"unavailable"}' }) : undefined,
  });
  if (state === "unavailable") await ctx.route("**/assets/fixtures/**", (r) => r.fulfill({ status: 503, contentType: "application/json", body: "{}" }));
  if (heavy) await ctx.route("**/__perf-heavy.js", (r) => r.fulfill({ status: 200, contentType: "application/javascript",
    body: "/*" + "x".repeat(heavy) + "*/void 0;\n" }));
  if (inject) await ctx.route(base + route.url, async (r) => {
    const res = await r.fetch(); const body = (await res.text()).replace("</head>", `<script src="${inject}" defer></script></head>`);
    r.fulfill({ response: res, body });
  });
  await ctx.addInitScript(observe);
  if (profile.throttle) await throttle(ctx, page, profile.throttle);
  const third = new Set(); const reqs = []; let chartLib = false;
  // Same-origin requests are counted when they start and when they settle, and
  // each size read is awaited before the context closes: under throttling,
  // requests finishing late were otherwise dropped from the weight.
  let started = 0, settled = 0; const sizing = [];
  const same = (req) => new URL(req.url()).origin === base;
  page.on("request", (req) => {
    const u = new URL(req.url());
    if (CHART_LIB.test(u.pathname)) chartLib = true;
    if (u.origin !== base && /^https?:$/.test(u.protocol)) third.add(u.host);
    if (u.origin === base) started++;
  });
  page.on("requestfailed", (req) => { if (same(req)) settled++; });
  page.on("requestfinished", (req) => {
    if (!same(req)) return;
    settled++;
    sizing.push(req.sizes().catch(() => null).then((s) => { reqs.push({ type: req.resourceType(), bytes: s ? s.responseBodySize + s.responseHeadersSize : 0 }); }));
  });
  const t0 = Date.now();
  await page.goto(base + route.url, { waitUntil: "load", timeout: profile.throttle ? 90000 : 30000 });
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.waitForFunction(() => window.__perf && window.__perf.ready !== null, null, { timeout: profile.throttle ? 45000 : 15000 }).catch(() => {});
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
  for (let waited = 0; settled < started && waited < (profile.throttle ? 20000 : 5000); waited += 100) await page.waitForTimeout(100);
  await Promise.all(sizing);
  const unsettled = started - settled;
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
    third_party_hosts: [...third].sort(), chart_lib: chartLib, page_errors: errors.length, unsettled_requests: unsettled,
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

// ---- Budgets ------------------------------------------------------------------
const cell = (s) => `${s.profile}/${s.state}`;
const CELL_METRICS = ["requests", "script_bytes", "style_bytes", "total_bytes", "cls"];
const TIMING_METRICS = ["fcp_ms", "lcp_ms", "ready_ms", "tbt_ms"];
function breaches(sample, budgets) {
  const b = ((budgets.routes || {})[sample.route] || {})[cell(sample)];
  if (!b) return [{ metric: "budget", value: null, budget: null, note: "no budget for this cell" }];
  const out = [];
  for (const m of CELL_METRICS) if (b[m] != null && sample[m] != null && sample[m] > b[m]) out.push({ metric: m, value: sample[m], budget: b[m] });
  // A cell's own timing budget (throttled profiles) replaces the global ceiling.
  for (const m of TIMING_METRICS) {
    const lim = b[m] != null ? b[m] : (budgets.timings || {})[m];
    if (lim != null && sample[m] != null && sample[m] > lim) out.push({ metric: m, value: sample[m], budget: lim });
  }
  return out;
}
// A profile listed in proposed_profiles is reported, not enforced, even when the file is approved.
const proposedProfile = (budgets, cellKey) => Object.prototype.hasOwnProperty.call(budgets.proposed_profiles || {}, cellKey.split("/")[0]);
// The rules in docs/validation/perf-budgets.md, applied to every sample of a cell.
function propose(samples, runId) {
  const max = (a) => Math.max(...a.filter((x) => x != null));
  const routes = {};
  for (const s of samples) (routes[s.route] = routes[s.route] || {})[cell(s)] = null;
  for (const r of Object.keys(routes)) for (const c of Object.keys(routes[r])) {
    const mine = samples.filter((s) => s.route === r && cell(s) === c);
    const kib = (m) => Math.ceil((max(mine.map((s) => s[m])) * 1.05) / 1024) * 1024;
    const cls = max(mine.map((s) => s.cls));
    routes[r][c] = { requests: max(mine.map((s) => s.requests)) + 2, script_bytes: kib("script_bytes"), style_bytes: kib("style_bytes"),
      total_bytes: kib("total_bytes"), cls: cls <= 0.1 ? 0.1 : Math.ceil(cls * 1.2 * 100) / 100 };
    // Throttled profiles: timings are meaningful there, so they get their own.
    const prof = PROFILES.find((p) => p.name === c.split("/")[0]);
    if (prof && prof.throttle) {
      for (const m of ["fcp_ms", "lcp_ms", "ready_ms"]) routes[r][c][m] = Math.ceil((max(mine.map((s) => s[m])) * 1.25) / 100) * 100;
      routes[r][c].tbt_ms = Math.max(200, Math.ceil((max(mine.map((s) => s.tbt_ms)) * 1.5) / 50) * 50);
    }
  }
  return {
    _note: "Per-route budgets for test/perf-baseline.cjs (#537). Generated by --propose-budgets from a measured run; rules and the update procedure are in docs/validation/perf-budgets.md. While status is \"proposed\", a breach is reported and does not fail; the owner sets \"approved\" to enforce it.",
    status: "proposed",
    measured: { at: new Date().toISOString(), runs: RUNS, site_digest: runId && runId.site_digest, browser: runId && runId.browser },
    rules: { requests: "max over runs + 2", bytes: "max over runs x 1.05, rounded up to a whole KiB", cls: "0.1 when the max over runs is at most 0.1; otherwise max over runs x 1.2, rounded up to 0.01", timings: "unthrottled profiles: Web Vitals 'good' thresholds, not derived from this runner", throttled_timings: "fcp, lcp and ready: max over runs x 1.25, rounded up to 100 ms; tbt: max(200, max over runs x 1.5, rounded up to 50 ms)" },
    timings: { fcp_ms: 1800, lcp_ms: 2500, tbt_ms: 200 },
    routes,
  };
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
      for (const route of ROUTES) for (const profile of RUN_PROFILES) for (const state of STATES)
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
      ok(`${route.key}: every same-origin request settled before weight was summed`, mine.every((s) => s.unsettled_requests === 0), mine.filter((s) => s.unsettled_requests).map((s) => `${cell(s)}: ${s.unsettled_requests}`));
      ok(`${route.key}: every sample recorded first paint, ready and weight`, mine.every((s) => s.fcp_ms != null && s.ready_ms != null && s.requests > 0),
        mine.filter((s) => !(s.fcp_ms != null && s.ready_ms != null && s.requests > 0)).map((s) => `${s.profile}/${s.state}`));
    }
    // Regression fixture: an added third-party script must be caught.
    const evil = await measure(browser, base, ROUTES[1], PROFILES[0], "complete", { inject: "https://heavy.example.invalid/bundle.js" });
    ok("regression fixture: an injected third-party script is reported as an unlisted host", evil.third_party_hosts.includes("heavy.example.invalid") && !(listed["research-index"] || []).includes("heavy.example.invalid"), evil.third_party_hosts);
    ok("measurement adds nothing to the built pages (no page references this tool)", !fs.readFileSync(path.join(H.SITE, "research/index.html"), "utf8").includes("__perf"));

    // Budgets.
    const runIdEarly = H.runIdentity(browser, { runs: RUNS });
    if (PROPOSE_OUT) { fs.writeFileSync(PROPOSE_OUT, JSON.stringify(propose(samples, runIdEarly), null, 2) + "\n"); console.log(`budgets proposed from this run → ${PROPOSE_OUT}`); }
    let budgetReport = null;
    if (fs.existsSync(BUDGETS_FILE)) {
      const budgets = JSON.parse(fs.readFileSync(BUDGETS_FILE, "utf8"));
      const enforce = budgets.status === "approved";
      const missing = samples.filter((s) => !(((budgets.routes || {})[s.route] || {})[cell(s)])).map((s) => `${s.route} ${cell(s)}`);
      ok("budgets: every measured route × profile × state has a budget", missing.length === 0, [...new Set(missing)]);
      ok("budgets: an approved budget file carries its approval record (date and approver)",
        !enforce || !!(budgets.approval && budgets.approval.date && budgets.approval.by), budgets.approval || null);
      const found = [];
      for (const s of samples) for (const b of breaches(s, budgets)) if (b.metric !== "budget") found.push({ route: s.route, cell: cell(s), ...b });
      const byKey = {};
      for (const f of found) { const k = `${f.route} ${f.cell} ${f.metric}`; byKey[k] = byKey[k] || { ...f, worst: f.value }; byKey[k].worst = Math.max(byKey[k].worst, f.value); }
      const txt = (f) => `${f.cell} ${f.metric} ${f.worst} > ${f.budget}`;
      for (const route of ROUTES) {
        const all = Object.values(byKey).filter((f) => f.route === route.key);
        const hard = enforce ? all.filter((f) => !proposedProfile(budgets, f.cell)) : [];
        const soft = all.filter((f) => !hard.includes(f));
        if (enforce) ok(`${route.key}: within its approved budget`, hard.length === 0, hard.map(txt));
        if (soft.length) console.log(`  WARN  ${route.key}: over a proposed budget (reported, not enforced): ${soft.map(txt).join("; ")}`);
        else if (!enforce) console.log(`  INFO  ${route.key}: within its proposed budget`);
      }
      // Regression fixture: the evaluator must catch a heavy same-origin script.
      const heavy = await measure(browser, base, ROUTES[1], PROFILES[0], "complete", { inject: "/__perf-heavy.js", heavy: HEAVY_BYTES });
      const hb = breaches(heavy, budgets).map((b) => b.metric);
      ok(`regression fixture: a ${HEAVY_BYTES / 1024} KiB same-origin script on the index breaches its script and total weight budgets`,
        hb.includes("script_bytes") && hb.includes("total_bytes"), { breaches: hb, script_bytes: heavy.script_bytes });
      budgetReport = { file: path.relative(path.join(__dirname, ".."), BUDGETS_FILE), status: budgets.status, enforced: enforce, proposed_profiles: Object.keys(budgets.proposed_profiles || {}), breaches: Object.values(byKey) };
    } else console.log("  INFO  no budget file: test/fixtures/perf-budgets.json");

    const chart = await chartDraw(browser);
    const runId = runIdEarly;
    const summary = [];
    for (const route of ROUTES) for (const profile of RUN_PROFILES) for (const state of STATES) {
      const s = samples.filter((x) => x.route === route.key && x.profile === profile.name && x.state === state);
      const row = { route: route.key, url: route.url, profile: profile.name, state, runs: s.length, third_party_hosts: s[0].third_party_hosts, chart_lib: s.some((x) => x.chart_lib) };
      for (const m of METRICS) row[m] = { median: median(s.map((x) => x[m])), range: spread(s.map((x) => x[m])) };
      summary.push(row);
    }
    const runner = { os: `${os.type()} ${os.release()}`, cpus: os.cpus().length, cpu_model: (os.cpus()[0] || {}).model, mem_gb: Math.round(os.totalmem() / 2 ** 30), node: process.version, throttling: Object.fromEntries(PROFILES.map((p) => [p.name, p.throttle ? `CPU ${p.throttle.cpu}x, network ${p.throttle.latency} ms latency, ${p.throttle.download_kbps} kbps down, ${p.throttle.upload_kbps} kbps up (Lighthouse mobile preset)` : "none"])), network: "loopback static server; third-party requests aborted" };
    const report = { generated_at: new Date().toISOString(), run: runId, runner, runs: RUNS, budgets: budgetReport, summary, chart_draw: chart && { ...chart, median_ms: median(chart.runs), range_ms: spread(chart.runs) }, samples };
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
