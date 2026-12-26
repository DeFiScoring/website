#!/usr/bin/env node
// Route coverage sweep (#741, #742 emulated part, #833). DFS-20261218-S38.
//
// Loads every built HTML route in dist/ (or SITE_DIR) in Chromium. Each route
// runs under the personas that can reach it (signed-out, member, Pro, admin)
// at 320×568, 390×844 and 1440×900. /api/* is answered from fixed stubs. Data
// endpoints answer 404 "stubbed", so every data-backed view is exercised in its
// missing-data / outage state. That is deliberate: it is the state a customer
// sees when the API is degraded, and it is the one the static site must
// recover from on its own.
//
// Per load it records:
//   overflow   document wider than the viewport, and the widest offenders
//   h1/main    one h1 and a <main> landmark
//   skip       first Tab stop is a skip link, or is already inside <main>
//              (nothing to skip, or the page put focus on its heading)
//   focus      Tab stops (first 15) with no visible focus indicator, or
//              focus landing on an invisible element
//   names      buttons/links without an accessible name, inputs without a
//              label, images without alt
//   targets    (phone widths) interactive targets smaller than 24×24 CSS px
//   charts     <canvas>/<svg> charts with no text alternative
//   stuck      a visible "Loading…" placeholder 3 s after load
//   errors     uncaught page errors
//   deadlinks  href="#" or javascript: links that are not buttons
//
// Output: JSON to OUT (default docs/validation/route-coverage/sweep.json) and
// viewport screenshots to SHOTS (default: scratch dir, not committed).
// Nothing here marks a device or assistive-technology check as passed: this
// is emulated Chromium only, and the JSON says so.
"use strict";

const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { chromium } = require("playwright");

const ROOT = path.resolve(__dirname, "..", "..");
const SITE = path.resolve(process.env.SITE_DIR || path.join(ROOT, "dist"));
const OUT = process.env.OUT || path.join(ROOT, "docs/validation/route-coverage/sweep.json");
const SHOTS = process.env.SHOTS || null;
const ONLY = process.env.ONLY ? new RegExp(process.env.ONLY) : null;

const VIEWPORTS = [
  { id: "320", width: 320, height: 568 },
  { id: "390", width: 390, height: 844 },
  { id: "1440", width: 1440, height: 900 },
  // The other widths of #833, loaded once per route with its last persona: they test layout, not access.
  { id: "360", width: 360, height: 740, once: true },
  { id: "375", width: 375, height: 667, once: true },
  { id: "430", width: 430, height: 932, once: true },
  { id: "768", width: 768, height: 1024, once: true },
];

const WALLET = "0x" + "a1".repeat(20);
const PERSONAS = {
  anon: { me: [401, { success: false, error: "unauthenticated" }] },
  member: { me: [200, { success: true, user: { id: "u-member", primary_wallet: WALLET, email: "member@example.test", is_admin: false }, subscription: { tier: "free", status: "active" } }] },
  pro: { me: [200, { success: true, user: { id: "u-pro", primary_wallet: WALLET, email: "pro@example.test", is_admin: false }, subscription: { tier: "pro", status: "active" } }] },
  admin: { me: [200, { success: true, user: { id: "u-admin", primary_wallet: WALLET, email: "ops@example.test", is_admin: true }, subscription: { tier: "pro", status: "active" } }] },
};

function personasFor(route) {
  if (route.startsWith("/admin/")) return ["anon", "member", "admin"];
  if (route.startsWith("/dashboard/") || route.startsWith("/account/")) return ["anon", "member", "pro"];
  return ["anon"];
}

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "application/javascript", ".css": "text/css", ".png": "image/png", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".json": "application/json", ".woff2": "font/woff2", ".webp": "image/webp", ".jpg": "image/jpeg" };

// Mirrors the Pages router: unknown paths get 404.html with a real 404.
function serve() {
  const server = http.createServer((req, res) => {
    const p = decodeURIComponent(new URL(req.url, "http://x").pathname);
    let file = path.join(SITE, p);
    if (!file.startsWith(SITE)) { res.writeHead(403); return res.end(); }
    if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, "index.html");
    else if (!fs.existsSync(file) && fs.existsSync(file + ".html")) file += ".html";
    if (!fs.existsSync(file)) {
      res.writeHead(404, { "content-type": TYPES[".html"] });
      return fs.createReadStream(path.join(SITE, "404.html")).pipe(res);
    }
    res.writeHead(200, { "content-type": TYPES[path.extname(file)] || "application/octet-stream" });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

function listRoutes() {
  const out = [];
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) { if (!/^(assets|prototype)$/.test(e.name) || d !== SITE) walk(f); }
      else if (e.name.endsWith(".html")) {
        let r = "/" + path.relative(SITE, f).split(path.sep).join("/");
        r = r.replace(/index\.html$/, "");
        out.push(r);
      }
    }
  })(SITE);
  // One unknown path per area, to exercise 404 recovery.
  out.push("/dashboard/no-such-view/", "/research/no-such-view/", "/no-such-page/");
  return out.filter((r) => !r.startsWith("/prototype/")).sort();
}

// Runs in the page.
function probe(isPhone) {
  const vw = window.innerWidth;
  const vis = (el) => {
    const s = getComputedStyle(el);
    if (s.display === "none" || s.visibility === "hidden" || +s.opacity === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const describe = (el) => {
    let d = el.tagName.toLowerCase();
    if (el.id) d += "#" + el.id;
    const cls = (typeof el.className === "string" ? el.className : "").trim().split(/\s+/).filter(Boolean).slice(0, 2);
    if (cls.length) d += "." + cls.join(".");
    return d;
  };
  const clippedByScroller = (el) => {
    for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
      const s = getComputedStyle(p);
      if (/(auto|scroll|hidden|clip)/.test(s.overflowX)) {
        const r = p.getBoundingClientRect();
        if (r.right <= vw + 1) return true;
      }
    }
    return false;
  };
  // <body> clips on a phone, so a page that is too wide shows it there.
  const docW = Math.max(document.documentElement.scrollWidth, document.body.scrollWidth);
  const offenders = [];
  if (docW > vw + 1) {
    for (const el of document.querySelectorAll("body *")) {
      if (!vis(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.right > vw + 1 && !clippedByScroller(el)) {
        offenders.push({ el: describe(el), right: Math.round(r.right), width: Math.round(r.width) });
      }
    }
  }
  // Keep the outermost offenders only.
  offenders.sort((a, b) => b.width - a.width);
  const name = (el) => (el.getAttribute("aria-label") || el.getAttribute("title") || (el.getAttribute("aria-labelledby") && [...el.getAttribute("aria-labelledby").split(/\s+/)].map((id) => (document.getElementById(id) || {}).textContent || "").join(" ")) || el.textContent || (el.querySelector("img[alt]") || {}).alt || "").trim();
  const unnamed = [];
  for (const el of document.querySelectorAll("a[href], button, [role=button]")) {
    if (vis(el) && !name(el)) unnamed.push(describe(el));
  }
  const unlabelled = [];
  for (const el of document.querySelectorAll("input:not([type=hidden]), select, textarea")) {
    if (!vis(el)) continue;
    const labelled = el.labels && el.labels.length || el.getAttribute("aria-label") || el.getAttribute("aria-labelledby") || el.getAttribute("title");
    if (!labelled) unlabelled.push(describe(el));
  }
  const noAlt = [...document.querySelectorAll("img:not([alt])")].filter(vis).map(describe);
  const small = [];
  if (isPhone) {
    for (const el of document.querySelectorAll("a[href], button, input:not([type=hidden]), select, [role=button], [role=tab]")) {
      if (!vis(el)) continue;
      const r = el.getBoundingClientRect();
      // Inline links inside running text are exempt (WCAG 2.5.8 inline exception).
      if (el.tagName === "A" && getComputedStyle(el).display === "inline" && el.parentElement && /^(P|LI|SPAN|SMALL|TD|DD)$/.test(el.parentElement.tagName)) continue;
      if (r.width < 24 || r.height < 24) small.push(describe(el) + ` ${Math.round(r.width)}×${Math.round(r.height)}`);
    }
  }
  const charts = [];
  for (const el of document.querySelectorAll("canvas, svg")) {
    if (!vis(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 120 || r.height < 60) continue; // icons
    if (el.getAttribute("aria-hidden") === "true") continue;
    const alt = el.getAttribute("aria-label") || el.getAttribute("aria-labelledby") || el.querySelector?.("title") || el.textContent.trim();
    const fig = el.closest("figure, [data-chart], .ds-chart, .chart");
    const table = fig && fig.querySelector("table, details");
    if (!alt && !table) charts.push(describe(el));
  }
  const loading = [...document.querySelectorAll("main *, body > *")].filter((el) => el.children.length === 0 && /^\s*(Loading|Fetching|Checking)\b[^]{0,40}(…|\.\.\.)?\s*$/i.test(el.textContent || "") && vis(el)).map((el) => describe(el) + ": " + el.textContent.trim().slice(0, 50));
  const dead = [...document.querySelectorAll('a[href="#"], a[href^="javascript:"]')].filter((a) => vis(a) && a.getAttribute("role") !== "button" && !a.hasAttribute("data-bs-toggle") && !a.closest("[role=tablist]")).map((a) => describe(a) + ": " + (a.textContent || "").trim().slice(0, 30));
  // Text contrast against the nearest solid background (gradients and
  // images are skipped, so this under-reports rather than guesses).
  const rgb = (c) => { const m = c.match(/rgba?\(([^)]+)\)/); if (!m) return null; const p = m[1].split(/[ ,\/]+/).filter(Boolean).map(Number); return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 }; };
  const lum = (c) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b); };
  const bgOf = (el) => { for (let p = el; p; p = p.parentElement) { const s = getComputedStyle(p); if (s.backgroundImage && s.backgroundImage !== "none") return null; const c = rgb(s.backgroundColor); if (c && c.a >= 0.95) return c; if (c && c.a > 0.05) return null; } return { r: 255, g: 255, b: 255, a: 1 }; };
  const lowContrast = [];
  for (const el of document.querySelectorAll("a, button, p, li, span, label, td, th, h1, h2, h3, h4, small, strong, dt, dd")) {
    if (!vis(el)) continue;
    const own = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim().length > 1);
    if (!own) continue;
    const s = getComputedStyle(el);
    const fg = rgb(s.color); const bg = bgOf(el);
    if (!fg || !bg || fg.a < 0.95) continue;
    const L1 = lum(fg), L2 = lum(bg);
    const ratio = (Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05);
    const large = parseFloat(s.fontSize) >= 24 || (parseFloat(s.fontSize) >= 18.66 && +s.fontWeight >= 700);
    if (ratio < (large ? 3 : 4.5)) lowContrast.push(describe(el) + ` ${ratio.toFixed(2)}:1 "${el.textContent.trim().slice(0, 30)}"`);
  }
  const main = document.querySelector("main, [role=main]");
  return {
    lowContrast: [...new Set(lowContrast)].slice(0, 8),
    lowContrastCount: lowContrast.length,
    title: document.title,
    docWidth: docW,
    overflow: docW > vw + 1,
    offenders: offenders.slice(0, 4),
    h1: [...document.querySelectorAll("h1")].filter(vis).map((h) => h.textContent.trim().slice(0, 80)),
    main: !!main,
    unnamed: [...new Set(unnamed)].slice(0, 8),
    unlabelled: [...new Set(unlabelled)].slice(0, 8),
    noAlt: noAlt.slice(0, 8),
    small: [...new Set(small)].slice(0, 10),
    smallCount: small.length,
    charts: charts.slice(0, 6),
    loading: [...new Set(loading)].slice(0, 5),
    dead: [...new Set(dead)].slice(0, 6),
    lead: ((main || document.body).innerText || "").replace(/\s+/g, " ").trim().slice(0, 220),
  };
}

function focusState() {
  const el = document.activeElement;
  if (!el || el === document.body) return { none: true };
  const s = getComputedStyle(el);
  const r = el.getBoundingClientRect();
  const visible = r.width > 0 && r.height > 0 && s.visibility !== "hidden" && r.bottom > -2 && r.right > -2;
  const outline = s.outlineStyle !== "none" && parseFloat(s.outlineWidth) > 0;
  const shadow = s.boxShadow && s.boxShadow !== "none";
  let d = el.tagName.toLowerCase();
  if (el.id) d += "#" + el.id;
  const cls = (typeof el.className === "string" ? el.className : "").trim().split(/\s+/).filter(Boolean).slice(0, 2);
  if (cls.length) d += "." + cls.join(".");
  return { el: d, text: (el.getAttribute("aria-label") || el.textContent || "").trim().slice(0, 40), visible, inMain: !!el.closest("main"), indicator: outline || shadow, offscreen: r.top > innerHeight * 4 };
}

async function runOne(browser, base, route, persona, vp) {
  const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, deviceScaleFactor: 1 });
  const [meStatus, meBody] = PERSONAS[persona].me;
  await ctx.addInitScript(() => { try { localStorage.setItem("defi_onboarding_state", '{"status":"skipped"}'); } catch (_) {} });
  const apiSeen = new Set();
  await ctx.route("**/*", (r) => {
    const u = new URL(r.request().url());
    if (u.origin !== base) return r.abort();
    // Static documentation pages under /api/ are navigations, not API calls.
    if (u.pathname.startsWith("/api/") && r.request().resourceType() !== "document") {
      apiSeen.add(u.pathname);
      const json = (s, b) => r.fulfill({ status: s, contentType: "application/json", body: JSON.stringify(b) });
      if (u.pathname === "/api/auth/me") return json(meStatus, meBody);
      if (persona === "anon") return json(401, { success: false, error: "unauthenticated" });
      if (u.pathname === "/api/wallets") return json(200, { success: true, wallets: [] });
      if (u.pathname.startsWith("/api/admin/") && persona !== "admin") return json(403, { success: false, error: "forbidden" });
      return json(404, { success: false, error: "stubbed" });
    }
    return r.continue();
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message.slice(0, 160)));
  let status = null;
  try {
    const resp = await page.goto(base + route, { waitUntil: "load", timeout: 20000 });
    status = resp && resp.status();
  } catch (e) { errors.push("navigation: " + e.message.slice(0, 120)); }
  await page.waitForTimeout(3000);
  const isPhone = vp.width < 768;
  let res;
  try { res = await page.evaluate(probe, isPhone); } catch (e) { res = { probeError: e.message.slice(0, 160) }; }
  if (SHOTS) {
    const file = path.join(SHOTS, `${route.replace(/^\/|\/$/g, "").replace(/\//g, "__") || "home"}.${persona}.${vp.id}.png`);
    try { await page.evaluate(() => window.scrollTo(0, 0)); await page.screenshot({ path: file }); res.shot = path.basename(file); } catch (_) {}
  }
  // Keyboard: first 15 Tab stops.
  const stops = [];
  try {
    await page.evaluate(() => { window.scrollTo(0, 0); if (document.activeElement) document.activeElement.blur(); });
    for (let i = 0; i < 15; i++) {
      await page.keyboard.press("Tab");
      const f = await page.evaluate(focusState);
      if (f.none) break;
      stops.push(f);
    }
  } catch (e) { errors.push("keyboard: " + e.message.slice(0, 100)); }
  res.status = status;
  res.skip = stops.length > 0 && (/skip/i.test(stops[0].text) || stops[0].inMain);
  res.focusStops = stops.length;
  res.focusNoIndicator = [...new Set(stops.filter((s) => s.visible && !s.indicator).map((s) => s.el + (s.text ? ` "${s.text}"` : "")))].slice(0, 6);
  res.focusInvisible = [...new Set(stops.filter((s) => !s.visible).map((s) => s.el))].slice(0, 6);
  res.errors = [...new Set(errors)].slice(0, 5);
  res.api = [...apiSeen].sort();
  await ctx.close();
  return res;
}

async function main() {
  if (!fs.existsSync(path.join(SITE, "index.html"))) { console.error(`No build at ${SITE}: run npm run build`); process.exit(1); }
  if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
  const server = await serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const exe = fs.existsSync("/opt/pw-browsers/chromium") ? { executablePath: "/opt/pw-browsers/chromium" } : {};
  const browser = await chromium.launch(exe);
  const jobs = [];
  for (const route of listRoutes()) {
    if (ONLY && !ONLY.test(route)) continue;
    for (const [k, persona] of personasFor(route).entries()) for (const vp of VIEWPORTS) if (!vp.once || k === personasFor(route).length - 1) jobs.push({ route, persona, vp });
  }
  const results = [];
  let i = 0;
  const N = +(process.env.CONCURRENCY || 6);
  await Promise.all(Array.from({ length: N }, async () => {
    while (i < jobs.length) {
      const j = jobs[i++];
      const r = await runOne(browser, base, j.route, j.persona, j.vp);
      results.push({ route: j.route, persona: j.persona, viewport: j.vp.id, ...r });
      if (results.length % 25 === 0) console.log(`  ${results.length}/${jobs.length}`);
    }
  }));
  await browser.close();
  server.close();
  results.sort((a, b) => (a.route + a.persona + a.viewport).localeCompare(b.route + b.persona + b.viewport));
  // ONLY retests some routes: the committed results of the other routes stay.
  let retests = [];
  if (ONLY && fs.existsSync(OUT)) {
    const prev = JSON.parse(fs.readFileSync(OUT, "utf8"));
    const swept = new Set(results.map((r) => r.route));
    results.push(...prev.results.filter((r) => !swept.has(r.route)));
    results.sort((a, b) => (a.route + a.persona + a.viewport).localeCompare(b.route + b.persona + b.viewport));
    retests = [...(prev.retests || []), { revision: process.env.REVISION || null, routes: [...swept].sort() }];
    Object.assign(process.env, { SESSION: prev.session, REVISION: prev.revision || "" });
  }
  const out = {
    version: "route-coverage-sweep/1",
    session: process.env.SESSION || "DFS-20261218-S38",
    revision: process.env.REVISION || null,
    environment: "Emulated Chromium (Playwright), deviceScaleFactor 1, /api/* stubbed. Not a physical device, not a screen reader, not a real backend.",
    viewports: VIEWPORTS,
    personas: Object.keys(PERSONAS),
    loads: results.length,
    retests,
    results,
  };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  // One result per line: diffable, and a third of the indented size.
  const head = JSON.stringify({ ...out, results: undefined }, null, 1).replace(/\n}$/, "");
  fs.writeFileSync(OUT, head + ',\n "results": [\n' + results.map((r) => "  " + JSON.stringify(r)).join(",\n") + "\n ]\n}\n");
  console.log(`wrote ${OUT} (${results.length} loads)`);
}

main().catch((e) => { console.error(e); process.exit(1); });
