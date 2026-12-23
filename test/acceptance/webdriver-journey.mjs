#!/usr/bin/env node
// Signed-out research journey in Firefox and WebKitGTK, over W3C WebDriver
// (#140, #139). The browser matrix needs Playwright's own engine builds; this
// drives the browsers a machine already has, so a second and third engine can
// be checked where those builds cannot be downloaded.
//
//   SITE_DIR=<research build> node test/acceptance/webdriver-journey.mjs [--json out.json]
//     [--engines firefox,webkitgtk] [--require firefox]
//   FIREFOX_BIN, GECKODRIVER                default: firefox, geckodriver on PATH
//   WEBKIT_DRIVER, WEBKIT_MINIBROWSER       default: WebKitWebDriver, the Debian MiniBrowser path
//   WebKitGTK needs a display: run under xvfb-run on a server.
//
// Per engine: six pages at 320, 390, 768 and 1280 px and with 200% root text
// (render, no sideways scroll, no undefined/NaN), keyboard from the index to
// an asset, back, a deep link, and an interrupted data source that recovers.
// A desktop window cannot be narrower than about 450 px, so widths under
// 760 px are a frame of that width in a desktop window.
//
// What this is not: Safari, iOS, Android, a physical device or assistive
// technology. WebKitGTK shares the engine with Safari, not the browser. An
// engine that is not installed is "not tested", never a pass. Exit 1 on a
// failure, when nothing was tested, or when a --require engine was not.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { siteDir } = require("../lib/site-dir.cjs");
const SITE = siteDir();
const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : null; };
const list = (v) => (v ? v.split(",").filter(Boolean) : []);
const WIDTHS = [320, 390, 768, 1280];
const FIXTURE = "/assets/fixtures/research/";
const TAB = "\uE004", ENTER = "\uE007";
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "application/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".woff2": "font/woff2", ".txt": "text/plain" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ENGINES = {
  firefox: {
    driver: process.env.GECKODRIVER || "geckodriver", args: (port) => ["--port", String(port)],
    browser: process.env.FIREFOX_BIN || "firefox",
    capabilities: (bin) => ({ browserName: "firefox", "moz:firefoxOptions": { ...(path.isAbsolute(bin) ? { binary: bin } : {}), args: ["-headless"], prefs: {
      "accessibility.tabfocus": 7, "datareporting.policy.dataSubmissionEnabled": false, "app.normandy.enabled": false, "services.settings.server": "http://127.0.0.1:9/" } } }),
  },
  webkitgtk: {
    driver: process.env.WEBKIT_DRIVER || "WebKitWebDriver", args: (port) => [`--port=${port}`],
    browser: process.env.WEBKIT_MINIBROWSER || "/usr/lib/x86_64-linux-gnu/webkit2gtk-4.1/MiniBrowser",
    capabilities: (bin) => ({ "webkitgtk:browserOptions": { binary: bin, args: ["--automation"] } }),
  },
};
const installed = (bin) => (path.isAbsolute(bin) ? fs.existsSync(bin) : spawnSync("sh", ["-c", `command -v "$1"`, "sh", bin]).status === 0);

// The built site. /api/* answers 401 (signed out). While `down` is set the
// research data source answers 503.
const state = { down: false };
function serve() {
  const server = http.createServer((req, res) => {
    const p = decodeURIComponent(new URL(req.url, "http://x").pathname);
    if (p.startsWith("/api/") || p === "/health") { res.writeHead(401, { "content-type": "application/json" }); return res.end('{"success":false,"error":"unauthenticated"}'); }
    if (state.down && p.startsWith(FIXTURE)) { res.writeHead(503, { "content-type": "application/json", "cache-control": "no-store" }); return res.end("{}"); }
    let file = path.join(SITE, p);
    if (!file.startsWith(SITE)) { res.writeHead(403); return res.end(); }
    if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, "index.html");
    if (!fs.existsSync(file)) { res.writeHead(404); return res.end("not found"); }
    res.writeHead(200, { "content-type": TYPES[path.extname(file)] || "application/octet-stream", "cache-control": "no-store" });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((r) => server.listen(0, "127.0.0.1", () => r(server)));
}
const freePort = () => new Promise((r) => { const s = http.createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => r(port)); }); });

async function run(name, base, rows) {
  const E = ENGINES[name];
  const missing = [E.driver, E.browser].filter((b) => !installed(b));
  if (missing.length) return { engine: name, tested: false, reason: `not installed: ${missing.map((m) => path.basename(m)).join(", ")}`, checks: [] };
  const port = await freePort();
  const driver = spawn(E.driver, E.args(port), { stdio: "ignore" });
  const checks = [];
  const ok = (check, pass, detail) => { checks.push({ check, pass: !!pass, ...(pass ? {} : { detail }) }); console.log(`${pass ? "PASS" : "FAIL"}  ${name} ${check}${pass ? "" : "  →  " + JSON.stringify(detail)}`); };
  const call = (method, p, body) => new Promise((resolve, reject) => {
    const r = http.request({ host: "127.0.0.1", port, path: p, method, timeout: 30000, headers: { "content-type": "application/json" } }, (s) => {
      let t = ""; s.on("data", (d) => { t += d; });
      s.on("end", () => { const v = JSON.parse(t || "{}").value; if (s.statusCode < 400) resolve(v); else reject(new Error(String(v && (v.message || v.error)).slice(0, 300))); });
    });
    r.on("timeout", () => r.destroy(new Error(`${method} ${p.replace(/^\/session\/[^/]+/, "")} did not answer in 30 s`)));
    r.on("error", reject);
    if (body) r.write(JSON.stringify(body));
    r.end();
  });
  let version = null;
  try {
    for (let i = 0; ; i++) { try { await call("GET", "/status"); break; } catch (e) { if (i > 40) throw e; await sleep(250); } }
    const s = await call("POST", "/session", { capabilities: { alwaysMatch: E.capabilities(E.browser) } });
    const P = "/session/" + s.sessionId;
    version = `${s.capabilities.browserName} ${s.capabilities.browserVersion}`;
    const js = (script) => call("POST", P + "/execute/sync", { script, args: [] });
    const go = (u) => call("POST", P + "/url", { url: base + u });
    const size = (width) => call("POST", P + "/window/rect", { width, height: 900 });
    const until = async (cond, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await js(`return !!(${cond})`)) return true; await sleep(100); } return false; };
    const key = (value) => call("POST", P + "/actions", { actions: [{ type: "key", id: "k", actions: [{ type: "keyDown", value }, { type: "keyUp", value }] }] });
    const ROWS = "document.querySelector('#rs-table tbody tr')";
    const pages = [
      ["index", "/research/", ROWS],
      ["asset", `/research/asset/?id=${rows[0]}`, "document.querySelector('[data-section=peers]') && !document.querySelector('#ra-peers[aria-busy]')"],
      ["compare", `/research/compare/?ids=${rows[0]},${rows[1]}`, "document.querySelector('main table')"],
      ["changelog", "/research/changelog/", "document.querySelector('#rl-body') && !document.querySelector('#rl-body [data-state=loading]')"],
      ["methodology", "/methodology/", "document.querySelector('h1')"],
      ["trust", "/trust/", "document.querySelector('#tc-rows') && !/Checking/.test(document.querySelector('#tc-rows').textContent)"],
    ];
    const read = `const m = document.querySelector("main") || document.body; const h = m.querySelector("h1") || document.querySelector("h1");
      return { view: innerWidth, content: document.documentElement.scrollWidth, h1: h ? h.textContent.trim() : null, junk: (/\\bNaN\\b|\\bundefined\\b|\\[object Object\\]/.exec(m.innerText) || [null])[0] };`;

    await go("/");
    await js(`localStorage.setItem("defi_onboarding_state", '{"status":"skipped","step":1}')`);
    for (const w of WIDTHS) {
      const framed = w < 760;
      await size(framed ? 800 : w);
      for (const [label, url, ready] of pages) {
        if (framed) {
          await go("/trust/");
          await js(`document.body.innerHTML = ""; document.body.style.margin = 0; const f = document.createElement("iframe"); f.id = "narrow";
            f.style.cssText = "border:0;width:${w}px;height:800px"; f.src = "${url}"; document.body.appendChild(f);`);
          await sleep(300);
          await call("POST", P + "/frame", { id: await call("POST", P + "/element", { using: "css selector", value: "#narrow" }) });
        } else await go(url);
        const shown = await until(ready), m = await js(read);
        ok(`${w}px ${label}: renders with a heading, no undefined or NaN, no sideways scroll`, shown && m.h1 && !m.junk && m.content <= m.view, { shown, ...m });
        if (framed) await call("POST", P + "/frame", { id: null });
      }
    }
    await size(1280);
    for (const [label, url, ready] of pages) {
      await go(url); await until(ready);
      await js('document.documentElement.style.fontSize = "200%"'); await sleep(150);
      const m = await js(read);
      ok(`200% root text ${label}: no sideways scroll at 1280px`, m.content <= m.view, m);
    }

    await go("/research/"); await until(ROWS);
    let stops = 0, reached = false;
    while (!reached && stops++ < 200) { await key(TAB); reached = await js(`return !!document.activeElement && document.activeElement.matches('#rs-table th a[href*="/research/asset/"]')`); }
    ok("keyboard: Tab reaches the first asset link", reached, { stops });
    ok("keyboard: the focus there is visible", await js(`const c = getComputedStyle(document.activeElement); return (c.outlineStyle !== "none" && parseFloat(c.outlineWidth) > 0) || c.boxShadow !== "none"`));
    await key(ENTER);
    ok("keyboard: Enter opens that asset", await until("location.pathname === '/research/asset/' && document.querySelector('#ra-body h2')"));
    await call("POST", P + "/back", {});
    ok("back returns to the index with its rows", await until(`location.pathname === "/research/" && ${ROWS}`));
    await go("/research/?sort=name"); await until(ROWS);
    ok("a deep link keeps its sort", await until(`(document.querySelector("#rs-table th[aria-sort=ascending]") || { dataset: {} }).dataset.key === "name"`));

    state.down = true;
    await go("/research/");
    ok("interrupted: unavailable with a retry, and no table", await until(`document.querySelector('#rs-results [data-state="unavailable"] a') && !document.querySelector("#rs-table")`));
    state.down = false;
    await js(`[...document.querySelectorAll('#rs-results [data-state="unavailable"] a')].find((a) => a.textContent === "Try again").focus()`);
    await key(ENTER);
    ok("interrupted: Try again recovers by keyboard", await until(ROWS));
    await call("DELETE", P);
  } catch (e) { ok("the run completed", false, e.message); } finally { state.down = false; driver.kill(); }
  return { engine: name, tested: true, version, checks };
}

const engines = list(arg("--engines")).length ? list(arg("--engines")) : Object.keys(ENGINES);
const need = list(arg("--require"));
const unknown = [...engines, ...need].filter((e) => !ENGINES[e]);
if (unknown.length) { console.error(`unknown engine: ${unknown.join(", ")}`); process.exit(2); }
const table = path.join(SITE, FIXTURE, "rankings-fungible-2026-12-01.json");
if (!fs.existsSync(path.join(SITE, "research/index.html")) || !fs.existsSync(table)) { console.error(`${SITE} has no research pages: build the site first`); process.exit(2); }
const rows = JSON.parse(fs.readFileSync(table, "utf8")).rows.map((r) => r.asset_id);

const server = await serve();
const out = [];
for (const e of engines) out.push(await run(e, `http://127.0.0.1:${server.address().port}`, rows)); // one at a time: they share the server's interrupted state
server.close();
for (const r of out) console.log(r.tested ? `${r.engine} (${r.version}): ${r.checks.filter((c) => c.pass).length}/${r.checks.length} passed` : `${r.engine}: not tested (${r.reason})`);
if (arg("--json")) fs.writeFileSync(arg("--json"), JSON.stringify({ evidence: "desktop engine over WebDriver, demo data; not Safari, a device or assistive technology", results: out }, null, 1) + "\n");
const untested = need.filter((e) => !out.some((r) => r.engine === e && r.tested));
if (untested.length) console.error(`required but not tested: ${untested.join(", ")}`);
process.exit(untested.length || !out.some((r) => r.tested) || out.some((r) => r.checks.some((c) => !c.pass)) ? 1 : 0);
