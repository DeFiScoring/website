// Shared plumbing for the browser suites of the public research slice (#108):
// a static server over the built site, a context that answers /api/* from a
// stub and aborts every third-party host, and a PASS/FAIL counter.
//
// Same approach as test/onboarding-a11y.cjs (which keeps its own copy so it is
// not coupled to these suites). Browser binary: CHROMIUM_PATH if set, else
// /opt/pw-browsers/chromium when present, else Playwright's own download.
"use strict";

const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

// SITE_DIR serves another build (a flag-on rehearsal copy, #597) without
// touching the default; unset, the Node build's dist/ (or _site/ when only
// that is built): test/lib/site-dir.cjs.
const { siteDir, BUILD_HINT } = require("./lib/site-dir.cjs");
const SITE = siteDir();
const TYPES = {
  ".html": "text/html; charset=utf-8", ".js": "application/javascript", ".css": "text/css",
  ".png": "image/png", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".json": "application/json",
  ".csv": "text/csv; charset=utf-8",
};

function chromiumLaunchOptions() {
  const explicit = process.env.CHROMIUM_PATH;
  if (explicit) {
    if (!fs.existsSync(explicit)) throw new Error(`CHROMIUM_PATH does not exist: ${explicit}`);
    return { executablePath: explicit };
  }
  const sandboxed = "/opt/pw-browsers/chromium";
  return fs.existsSync(sandboxed) ? { executablePath: sandboxed } : {};
}

function requireBuilt(rel) {
  if (!fs.existsSync(path.join(SITE, rel))) {
    console.error(`No ${path.join(SITE, rel)}: build the site first (${process.env.SITE_DIR ? `SITE_OUT=${SITE} node scripts/build-site.mjs` : BUILD_HINT}).`);
    process.exit(1);
  }
}

function serve() {
  const server = http.createServer((req, res) => {
    const p = decodeURIComponent(new URL(req.url, "http://x").pathname);
    let file = path.join(SITE, p);
    if (!file.startsWith(SITE)) { res.writeHead(403); return res.end(); }
    if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, "index.html");
    else if (!fs.existsSync(file) && fs.existsSync(file + ".html")) file += ".html";
    if (!fs.existsSync(file)) { res.writeHead(404); return res.end("not found"); }
    res.writeHead(200, { "content-type": TYPES[path.extname(file)] || "application/octet-stream" });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

// opts.api(url, route) answers /api/*; default answers 404 JSON. A handler
// may return a Promise to simulate a slow response.
/** Stacked (phone-width) tables that show a "Sort by" bar with nothing to sort. */
const emptySortBars = (page) => page.evaluate(() => (innerWidth > 760 ? [] : [...document.querySelectorAll("table.rs-table")]
  .filter((t) => t.tHead && !t.tHead.querySelector("[data-sort]") && t.tHead.getClientRects().length).map((t) => t.id || t.className)));

async function newPage(browser, base, { width = 1280, height = 800, api, deviceScaleFactor = 1 } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor });
  await ctx.route("**/*", (route) => {
    const u = new URL(route.request().url());
    if (u.origin !== base) return route.abort();
    if (u.pathname.startsWith("/api/")) {
      if (api) return api(u, route);
      return route.fulfill({ status: 404, contentType: "application/json", body: '{"success":false,"error":"stubbed"}' });
    }
    return route.continue();
  });
  const page = await ctx.newPage();
  lastPage = page;
  const errors = [];
  page.on("pageerror", (e) => { errors.push(e.message); console.log(`    [pageerror] ${e.message}`); });
  return { ctx, page, errors };
}

// A touch screen, so that (pointer: coarse) applies: pass it to newPage in place of the browser.
const touchScreen = (browser) => ({ newContext: (o) => browser.newContext({ ...o, hasTouch: true, isMobile: true }) });

// How high the area is that opens each link, tested by pressing down its first letters: the
// link's own box plus what a style adds around it, less what another control covers.
const reach = (page, selector) => page.$$eval(selector, (links) => links.map((a) => {
  a.scrollIntoView({ block: "center", behavior: "instant" });
  const r = a.getBoundingClientRect();
  let n = 0;
  for (let y = r.top - 40; y <= r.bottom + 40; y++) if (((document.elementFromPoint(r.left + 8, y) || {}).closest?.("a") || null) === a) n++;
  return n;
}));

// What moves by itself on a page (layout shifts, #537): recordMoves is an init script, and
// moves(page) reads and forgets what it saw. The browser leaves out what moves right after a
// visitor's click, page.click() included, but not after a click by script.
const recordMoves = () => {
  window.__moves = [];
  new PerformanceObserver((l) => l.getEntries().forEach((e) => window.__moves.push([Math.round(e.value * 1e4) / 1e4, e.sources.map((s) => s.node && (s.node.id || s.node.nodeName)).join("+")])))
    .observe({ type: "layout-shift", buffered: true });
};
const moves = async (page) => { await page.waitForTimeout(300); return page.evaluate(() => window.__moves.splice(0)); };

// Which build a run tested (#597): the directory and a digest of every file
// in it (path and bytes, in path order). Two runs with the same digest
// served the same files; the default build and a rehearsal copy differ.
function siteIdentity(dir = SITE) {
  const crypto = require("node:crypto");
  const files = [];
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f); else if (e.isFile()) files.push(f);
    }
  })(dir);
  files.sort();
  const h = crypto.createHash("sha256");
  for (const f of files) { h.update(path.relative(dir, f)); h.update("\0"); h.update(fs.readFileSync(f)); h.update("\0"); }
  return { dir, files: files.length, digest: h.digest("hex") };
}

// The research_entry state a build actually has: the home page links to
// /research/ only when the flag is on (#376).
function researchEntryOn(dir = SITE) {
  const home = path.join(dir, "index.html");
  return fs.existsSync(home) && /href="\/research\/"/.test(fs.readFileSync(home, "utf8"));
}

// Which build a site directory came from: SITE_BUILDER when the job that
// built it says so; else the Node build, recognised by the release.json it
// writes (with built_at; Jekyll only copied the workflow's {"sha"} stamp).
function siteBuilder(dir = SITE) {
  if (process.env.SITE_BUILDER) return process.env.SITE_BUILDER;
  try {
    const rel = JSON.parse(fs.readFileSync(path.join(dir, "release.json"), "utf8"));
    if (typeof rel.built_at === "string") return fs.existsSync(path.join(dir, "_worker.js")) ? "node-pages" : "node-worker";
  } catch {}
  return "unrecorded";
}

// One line naming what ran: browser and version, Playwright, the builder
// (siteBuilder above), the flag and the build.
// Appended to the GitHub step summary when there is one.
function runIdentity(browser, extra = {}) {
  let pw = "unknown";
  try { pw = require("playwright/package.json").version; } catch {}
  const site = siteIdentity();
  const id = {
    browser: `${browser.browserType().name()} ${browser.version()}`, playwright: pw,
    builder: siteBuilder(), research_entry: researchEntryOn() ? "on" : "off",
    site_dir: site.dir, site_files: site.files, site_digest: site.digest, ...extra,
  };
  const line = Object.entries(id).map(([k, v]) => `${k}=${v}`).join(" ");
  console.log(`run: ${line}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    try { fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `- ${path.basename(process.argv[1])}: \`${line}\`\n`); } catch {}
  }
  return id;
}

// First failure of a suite (#579): the check, the URL of the page opened
// last and, while that page is still open, a screenshot, written to
// $BROWSER_FAILURE_DIR (CI: under $RUNNER_TEMP, uploaded as an artifact;
// default: the system temp folder, so a local run leaves the checkout clean).
// The URL file is written at once; the screenshot is best effort. Later
// failures are only logged. Nothing here changes a result.
let lastPage = null, captured = false;
function captureFirstFailure(name, detail) {
  if (captured) return null;
  captured = true;
  const suite = path.basename(process.argv[1] || "suite").replace(/\.[cm]?js$/, "");
  const dir = path.resolve(process.env.BROWSER_FAILURE_DIR || path.join(require("node:os").tmpdir(), "defi-browser-failures"), suite);
  let url = null;
  try { url = lastPage && !lastPage.isClosed() ? lastPage.url() : null; } catch {}
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "first-failure.json"), JSON.stringify({ suite, check: name, detail: detail === undefined ? null : detail, url, at: new Date().toISOString(), site_dir: SITE }, null, 2));
    if (lastPage && !lastPage.isClosed()) lastPage.screenshot({ path: path.join(dir, "first-failure.png") }).catch(() => {});
    console.log(`  (first failure captured: ${path.relative(process.cwd(), dir)}/first-failure.json${url ? `, ${url}` : ""})`);
  } catch {}
  return dir;
}

function counter() {
  const c = { passed: 0, failed: 0 };
  c.check = (name, ok, detail) => {
    if (ok) { c.passed++; console.log(`  PASS  ${name}`); }
    else {
      c.failed++; console.log(`  FAIL  ${name}${detail !== undefined ? `  (${typeof detail === "string" ? detail : JSON.stringify(detail)})` : ""}`);
      captureFirstFailure(name, detail);
    }
    return !!ok;
  };
  return c;
}

// The page is wider than the screen? (390px / 200% zoom reflow check.) <body>
// clips on a phone, so what is lost shows in its own width and not in <html>'s.
const horizontalOverflow = (page) => page.evaluate(() =>
  Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - document.documentElement.clientWidth);

// The announcement a view makes. state.js clears the view's live region and writes it on the next
// animation frame, so it can arrive just after the content: wait for it. False if it never comes.
const heard = (page, view, re, timeout = 3000) => page.waitForFunction(([v, src]) =>
  new RegExp(src).test((document.querySelector(`#${v} [data-defi-live]`) || {}).textContent || ""), [view, re.source], { timeout }).then(() => true, () => false);

module.exports = {
  heard, captureFirstFailure, siteIdentity, siteBuilder, researchEntryOn, runIdentity, SITE, chromiumLaunchOptions, requireBuilt, serve, newPage, touchScreen, reach, recordMoves, moves, emptySortBars, counter, horizontalOverflow };
