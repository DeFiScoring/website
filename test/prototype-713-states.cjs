#!/usr/bin/env node
// The way back and the empty, failure and recovery states added to the #713
// boards for the 57 register entries that lacked one (#713, #741). A tests.yml
// browser step (needs Chromium). It opens the built prototype pages, so
// prototype/713/ must be current.
//
//   node scripts/build-prototype-713.mjs && node test/prototype-713-states.cjs [--root <dir with prototype/713>]
//
// Each case in fixtures/prototype-713-states.json opens a page, presses the named buttons
// (or a #id, for a row with a long name; "=x" picks x in the State control;
// {"set": label, "to": value} fills or picks a field) in order, then checks what
// is and is not on screen. --cases <file> runs another list. Every page must
// also run without script errors, repeated ids or sideways page scroll.
// Headless Chromium emulation of a design prototype: not a device or
// screen-reader test, and not backend behaviour.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const H = require("./browser-harness.cjs");
const { chromium } = require("playwright");

const ri = process.argv.indexOf("--root");
const ROOT = ri > 0 ? path.resolve(process.argv[ri + 1]) : path.resolve(__dirname, "..");
const ci = process.argv.indexOf("--cases");
const ALL = require("./fixtures/prototype-713-states.json");
const CASES = ci > 0 ? JSON.parse(fs.readFileSync(process.argv[ci + 1], "utf8")) : ALL;
const flat = (s) => s.replace(/\s+/g, " ").trim();

(async () => {
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  const context = await browser.newContext();
  await context.route(/^https?:/, (r) => r.abort());
  const out = new Array(CASES.length);

  async function run(t) {
    const page = await context.newPage(), bad = [];
    page.setDefaultTimeout(4000);
    page.on("pageerror", (e) => bad.push("error " + e.message));
    page.on("console", (m) => { if (m.type() === "error" && !/Failed to load|ERR_/.test(m.text())) bad.push("console " + m.text()); });
    try {
      await page.setViewportSize({ width: t.width, height: t.width >= 1000 ? 900 : t.width === 320 ? 568 : 844 });
      await page.goto(pathToFileURL(path.join(ROOT, "prototype/713", t.page + ".html")).href + (t.query ? "?" + t.query : ""), { waitUntil: "load" });
      for (const s of t.steps) {
        if (s.set) { const f = page.getByLabel(s.set, { exact: true }).first(); if (await f.evaluate((e) => e.tagName === "SELECT")) await f.selectOption(s.to); else await f.fill(s.to); continue; }
        if (s[0] === "=") { await page.getByLabel("Research state shown").selectOption(s.slice(1)); continue; }
        const named = s[0] === "#" ? page.locator(s) : page.getByRole("button", { name: s, exact: true }).or(page.getByRole("radio", { name: s, exact: true })).or(page.getByRole("tab", { name: s, exact: true })).first();
        await named.click();
      }
      const got = await page.evaluate(() => {
        const ids = [...document.querySelectorAll("[id]")].map((e) => e.id);
        return { text: document.getElementById("dc-root").innerText, over: document.documentElement.scrollWidth - innerWidth, twice: ids.filter((x, i) => ids.indexOf(x) !== i) };
      });
      const text = flat(got.text);
      for (const h of t.has) if (!text.includes(flat(h))) bad.push("missing: " + h);
      for (const h of t.not) if (text.includes(flat(h))) bad.push("still there: " + h);
      if (got.over > 0) bad.push("page scrolls sideways by " + got.over);
      if (got.twice.length) bad.push("repeated ids " + got.twice);
    } catch (e) { bad.push(e.message.split("\n")[0]); }
    await page.close();
    return bad;
  }

  let next = 0;
  await Promise.all(Array.from({ length: 6 }, async () => { while (next < CASES.length) { const i = next++; out[i] = await run(CASES[i]); } }));
  await browser.close();
  CASES.forEach((t, i) => console.log(`  ${out[i].length ? "FAIL" : "PASS"}  ${t.page} @ ${t.width}: ${t.name}${out[i].length ? "  " + JSON.stringify(out[i]).slice(0, 500) : ""}`));
  const failed = out.filter((b) => b.length).length;
  console.log("\nsuite-result " + JSON.stringify({ suite: "prototype-713-states", passed: CASES.length - failed, failed, total: CASES.length }));
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
