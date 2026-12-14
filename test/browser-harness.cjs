// Shared plumbing for the browser suites of the public research slice (#108):
// a static server over the Jekyll _site/, a context that answers /api/* from a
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
// touching the default _site/; unset, every suite serves _site/ as before.
const SITE = path.resolve(process.env.SITE_DIR || path.join(__dirname, "..", "_site"));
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
    console.error(`No ${path.join(SITE, rel)}: run the Jekyll build first (bundle exec jekyll build${process.env.SITE_DIR ? ` --destination ${SITE}` : ""}).`);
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

// One line naming what ran: browser and version, Playwright, the builder
// (SITE_BUILDER, set by the job that built it), the flag and the build.
// Appended to the GitHub step summary when there is one.
function runIdentity(browser, extra = {}) {
  let pw = "unknown";
  try { pw = require("playwright/package.json").version; } catch {}
  const site = siteIdentity();
  const id = {
    browser: `${browser.browserType().name()} ${browser.version()}`, playwright: pw,
    builder: process.env.SITE_BUILDER || "unrecorded", research_entry: researchEntryOn() ? "on" : "off",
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

// The page scrolls sideways? (390px / 200% zoom reflow check.)
const horizontalOverflow = (page) => page.evaluate(() =>
  document.documentElement.scrollWidth - document.documentElement.clientWidth);

module.exports = {
  captureFirstFailure, siteIdentity, researchEntryOn, runIdentity, SITE, chromiumLaunchOptions, requireBuilt, serve, newPage, counter, horizontalOverflow };
