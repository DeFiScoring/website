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

const SITE = path.resolve(__dirname, "..", "_site");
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
    console.error(`No _site/${rel}: run the Jekyll build first (bundle exec jekyll build).`);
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
  const errors = [];
  page.on("pageerror", (e) => { errors.push(e.message); console.log(`    [pageerror] ${e.message}`); });
  return { ctx, page, errors };
}

function counter() {
  const c = { passed: 0, failed: 0 };
  c.check = (name, ok, detail) => {
    if (ok) { c.passed++; console.log(`  PASS  ${name}`); }
    else { c.failed++; console.log(`  FAIL  ${name}${detail !== undefined ? `  (${typeof detail === "string" ? detail : JSON.stringify(detail)})` : ""}`); }
  };
  return c;
}

// The page scrolls sideways? (390px / 200% zoom reflow check.)
const horizontalOverflow = (page) => page.evaluate(() =>
  document.documentElement.scrollWidth - document.documentElement.clientWidth);

module.exports = { SITE, chromiumLaunchOptions, requireBuilt, serve, newPage, counter, horizontalOverflow };
