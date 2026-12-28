#!/usr/bin/env node
// Trust center (#820) in a real browser: component states only from evidence, and
// the public corrections log read from the real /api/v1/corrections handler over a
// synthetic registry (test/lib/v1-world.mjs). Chromium emulation at 320, 390, 768,
// 1440 px and 200% zoom, not device or assistive-technology evidence.
//
// Needs a built site and a browser, so it is not part of `npm test`:
//   npm run build && node --no-warnings test/trust-center-a11y.cjs
"use strict";
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");
const T = H.counter(), ok = T.check;
const VIEWPORTS = [["320px", 320, 568], ["390px", 390, 844], ["768px", 768, 1024], ["1440px", 1440, 900], ["200% zoom", 640, 400]];

(async () => {
  H.requireBuilt("trust/index.html");
  const at = (f) => import(pathToFileURL(path.join(__dirname, f)).href);
  const { buildV1World, NOW } = await at("lib/v1-world.mjs");
  const { handleV1 } = await at("../worker/handlers/v1/index.js");
  const w = await buildV1World();
  const real = async (u, route) => {
    const res = await handleV1(new Request("https://t.invalid" + u.pathname + u.search), { HEALTH_DB: w.db }, { now: () => NOW });
    return route.fulfill({ status: res.status, contentType: res.headers.get("content-type"), body: await res.text() });
  };
  const server = await H.serve(), base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  const settled = (page) => page.waitForFunction(() => document.getElementById("tc-corrections").dataset.state && !/Checking/.test(document.getElementById("tc-rows").textContent));
  const open = async (width, height, api) => {
    const s = await H.newPage(browser, base, { width, height, api });
    await s.page.goto(base + "/trust/");
    await settled(s.page);
    return s;
  };
  try {
    for (const [name, width, height] of VIEWPORTS) {
      const { ctx, page, errors } = await open(width, height, real);
      const row = await page.$eval("#tc-corr-table tbody tr", (r) => r.innerText);
      ok(`${name}: the decided correction is listed with its date, record and decision`, /\d{4}-\d\d-\d\d/.test(row) && /Ticker/.test(row) && /ast_/.test(row) && /Corrected/.test(row), row);
      const links = await page.$$eval("#tc-corr-table a", (a) => a.map((x) => x.getAttribute("href")));
      const answers = await Promise.all(links.map(async (h) => (await handleV1(new Request("https://t.invalid" + h), { HEALTH_DB: w.db }, { now: () => NOW })).json()));
      ok(`${name}: "before" and "after" open two different records of that asset`, answers.length === 2 && answers[0].data.ticker !== answers[1].data.ticker, answers.map((a) => a.data));
      ok(`${name}: no evidence is Unknown, and the banner does not claim scores are paused`, !/Operational/.test(await page.textContent("#tc-rows")) && !/paused/.test(await page.textContent("#tc-banner")));
      ok(`${name}: no sideways page scroll, no script error`, (await H.horizontalOverflow(page)) <= 0 && !errors.length, errors);
      const reached = new Set();
      for (let i = 0; i < 60; i++) { await page.keyboard.press("Tab"); reached.add(await page.evaluate(() => (document.activeElement.id || document.activeElement.textContent || "").trim())); }
      ok(`${name}: keyboard reaches the retry button and both record links`, ["tc-retry", "Record before", "Record after"].every((x) => reached.has(x)), [...reached]);
      await ctx.close();
    }
    const empty = (u, route) => route.fulfill({ contentType: "application/json", body: JSON.stringify({ data: [], meta: { schema_version: "1.0.0", as_of: null, generated_at: null }, status: "empty", links: { self: "" } }) });
    let s = await open(390, 844, empty);
    ok("empty: says none has been decided, with no table", /No correction request has been decided yet/.test(await s.page.textContent("#tc-corrections")) && !(await s.page.isVisible("#tc-corr-table table")));
    await s.ctx.close();
    let down = true;
    s = await open(390, 844, (u, route) => (down ? route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html>" }) : real(u, route)));
    ok("unreadable: says so and does not say there are none", /could not be read/.test(await s.page.textContent("#tc-corrections")) && !/No correction/.test(await s.page.textContent("#tc-corrections")));
    down = false;
    await s.page.focus("#tc-retry"); await s.page.keyboard.press("Enter");
    await s.page.waitForSelector("#tc-corr-table tbody tr");
    ok("unreadable: Check again recovers with the keyboard, focus stays", await s.page.evaluate(() => document.activeElement.id === "tc-retry"));
    await s.ctx.close();
  } finally { await browser.close(); server.close(); }
  console.log(`\n${T.passed}/${T.passed + T.failed} passed`);
  process.exit(T.failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
