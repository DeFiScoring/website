#!/usr/bin/env node
// Network admission test modes, #739 design decision D8 (pass3/O24Desk, O24Phone).
// A tests.yml browser step (needs Chromium), like prototype-713-p20-p25.cjs.
// It opens the built prototype pages, so prototype/713/ must be current.
//
//   node scripts/build-prototype-713.mjs && node test/prototype-713-o24-test-modes.cjs
//
// Checks that the admission list holds 25 mainnet decisions plus two test
// modes (Sepolia and fixture mode), listed apart, never published and with no
// live switch; that blocked rows don't read as coverage; and that the boards
// render with no error or overflow at 1440×900, 390×844 and 320×568.
// Headless Chromium emulation of a design prototype: not backend behaviour.
"use strict";
const path = require("node:path");
process.env.SITE_DIR = path.resolve(__dirname, "..");
const H = require("./browser-harness.cjs");
const { chromium } = require("playwright");

const REFLOW_905 = ".p713-fixed{max-width:100%}.p713-fixed>*{max-width:100%}";

(async () => {
  const results = [];
  const ok = (n, c, d) => { results.push(!!c); console.log(`  ${c ? "PASS" : "FAIL"}  ${n}${c ? "" : "  " + JSON.stringify(d)}`); };
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  const server = await H.serve();
  const base = `http://127.0.0.1:${server.address().port}`;

  async function open(board, query, v) {
    const r = await H.newPage(browser, base, { width: v.width, height: v.height, deviceScaleFactor: 1 });
    const consoleErrors = [];
    const failedReqs = [];
    r.page.on("requestfailed", (q) => failedReqs.push(q.url()));
    r.page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text()); });
    await r.page.goto(`${base}/prototype/713/pass3/${board}.html${query ? "?" + query : ""}`, { waitUntil: "load" });
    if (v.reflow) await r.page.addStyleTag({ content: REFLOW_905 });
    if (v.wideFont) await r.page.addStyleTag({ content: '#dc-root *{font-family:"DejaVu Sans Mono",monospace!important}' });
    await r.page.waitForSelector("#dc-root > *");
    // The harness blocks other origins; the Inter stylesheet's failed load is expected.
    const fontOnly = failedReqs.every((u) => u.startsWith("https://fonts.googleapis.com/"));
    r.consoleErrors = fontOnly ? consoleErrors.filter((e) => !/^Failed to load resource/.test(e)) : consoleErrors.concat(failedReqs);
    r.root = r.page.locator("#dc-root");
    r.text = () => r.root.innerText();
    r.btn = (name) => r.root.getByRole("button", { name, exact: false }).first();
    r.fit = () => r.page.evaluate(() => {
      const root = document.getElementById("dc-root");
      const rb = root.firstElementChild.getBoundingClientRect();
      let outside = 0;
      for (const el of root.querySelectorAll("*")) {
        const b = el.getBoundingClientRect();
        if (b.width && (b.right > rb.right + 1 || b.left < rb.left - 1)) outside++;
      }
      return { overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth, outside };
    });
    return r;
  }

  const desk = { width: 1440, height: 900 };
  console.log("O24Desk admission list (1440×900)");
  {
    const r = await open("O24Desk", null, desk);
    let t = await r.text();
    ok("heading names 25 mainnet decisions and 2 test modes", /25 mainnet decisions and 2 test modes/.test(t));
    ok("filters: All 27 and Test modes 2", (await r.btn("All 27").count()) === 1 && (await r.btn("Test modes 2").count()) === 1);
    ok("caption counts 27 rows", /All 27 · 25 mainnet decisions and 2 test modes/.test(t));
    ok("no 'Bridge-only view' and no 'Show all 26' left", !/Bridge-only view|Show all 26/i.test(t));
    await r.btn("Test modes 2").click();
    t = await r.text();
    ok("test filter shows 2 of 27: Sepolia and Fixture mode", /2 of 27 shown/.test(t) && (await r.btn("Sepolia").count()) === 1 && (await r.btn("Fixture mode").count()) === 1);
    await r.btn("Fixture mode").click();
    t = await r.text();
    ok("fixture detail: test mode 2, no network, never published", /Test mode 2 · no network/.test(t) && /never published/i.test(t));
    ok("fixture detail: a 'no live switch' panel and no enable or publish control",
      /Test mode · no live switch/.test(t) && (await r.root.getByRole("button", { name: /enable|switch live|go live|publish/i }).count()) === 0);
    await r.btn("Test modes 2").click();
    await r.btn("Sepolia").click();
    t = await r.text();
    ok("Sepolia detail: test mode 1, testnet, with the same no-live-switch panel", /Test mode 1 · testnet/.test(t) && /Test mode · no live switch/.test(t));
    await r.btn("Blocked 24").click();
    await r.root.locator("tbody th button").first().click();
    t = await r.text();
    ok("blocked network: 'Not admitted · bridge records only', and says bridge records aren't coverage", /Not admitted · bridge records only/.test(t) && /not coverage of this network/.test(t));
    ok("no script or console errors", !r.errors.length && !r.consoleErrors.length, r.errors.concat(r.consoleErrors));
    await r.ctx.close();
  }

  console.log("\nFit and errors");
  const VIEWS = [
    { id: "1440", width: 1440, height: 900 },
    { id: "390", width: 390, height: 844 },
    { id: "320", width: 320, height: 568, reflow: true },
    { id: "320 wide font", width: 320, height: 568, reflow: true, wideFont: true },
  ];
  for (const [board, query, views] of [["O24Desk", null, VIEWS.slice(0, 1)], ["O24Phone", null, VIEWS.slice(1)], ["O24Phone", "scenario=clear", VIEWS.slice(1)]]) {
    for (const v of views) {
      const r = await open(board, query, v);
      const m = await r.fit();
      const t = await r.text();
      const named = board !== "O24Phone" || /two test modes, Sepolia and fixture mode/.test(t);
      ok(`${board}${query ? "?" + query : ""} @ ${v.id}: no overflow, nothing outside the board, no errors${board === "O24Phone" ? ", names both test modes" : ""}`,
        m.overflow <= 0 && !m.outside && !r.errors.length && !r.consoleErrors.length && named, { m, named, e: r.errors.concat(r.consoleErrors) });
      await r.ctx.close();
    }
  }

  await browser.close();
  server.close();
  const passed = results.filter(Boolean).length;
  console.log(`\nsuite-result ${JSON.stringify({ suite: "prototype-713-o24-test-modes", passed, failed: results.length - passed, total: results.length })}`);
  process.exit(passed === results.length ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
