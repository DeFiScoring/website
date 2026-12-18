#!/usr/bin/env node
// Print visual check for R15/R16 sections in the shared Pro report (#783, #784).
//
// Loads the committed print fixtures (test/fixtures/pro-reports/risk-sections/*.html,
// written by scripts/build-pro-risk-samples.mjs) in Chromium with every network
// request refused, then checks:
//   - print media at A4 and Letter widths: no clipped cell, no document overflow,
//     disclosures footer visible, the R15/R16 tables present with their captions;
//   - page.pdf() produces a PDF for A4 and Letter (page count recorded);
//   - the on-screen preview at 390 and 320 px: no page-level horizontal scroll;
//   - no request of any kind (local only: no fonts, logos, trackers or renderers);
//   - visual regression: a 794 px print screenshot of three specimens compared
//     pixel by pixel (in a canvas, no extra dependency) with the committed
//     baseline. A baseline taken with another Chromium major version is skipped
//     and labelled, never silently passed.
//
// Not part of `npm test` (needs a browser). Run:
//   node test/pro-risk-print.cjs              check
//   node test/pro-risk-print.cjs --update     rewrite the visual baselines
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");

const DIR = path.join(__dirname, "fixtures/pro-reports/risk-sections");
const VIS = path.join(DIR, "visual");
const UPDATE = process.argv.includes("--update");
const T = H.counter();
const ok = T.check;
const BASELINED = ["treasury-baseline", "performance-complete", "treasury-unknown-capacity"];
const MAX_DIFF_RATIO = 0.002; // anti-aliasing tolerance: 0.2% of pixels

(async () => {
  const names = fs.readdirSync(DIR).filter((f) => f.endsWith(".html")).map((f) => f.replace(/\.html$/, "")).sort();
  ok(`found the print fixtures (${names.length})`, names.length >= 8);
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  const major = browser.version().split(".")[0];
  const requests = [];
  const newPage = async (viewport) => {
    const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1 });
    await ctx.route("**/*", (route) => { requests.push(route.request().url()); return route.abort(); });
    return { ctx, page: await ctx.newPage() };
  };

  for (const name of names) {
    const html = fs.readFileSync(path.join(DIR, `${name}.html`), "utf8");
    for (const [paper, width] of [["A4", 794], ["Letter", 816]]) {
      const { ctx, page } = await newPage({ width, height: 1123 });
      await page.setContent(html, { waitUntil: "load" });
      await page.emulateMedia({ media: "print" });
      const m = await page.evaluate(() => {
        const clipped = [...document.querySelectorAll("td,th,caption,p,li")].filter((e) => e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).overflow !== "visible").map((e) => e.textContent.slice(0, 60));
        const wide = [...document.querySelectorAll("table")].filter((t) => t.getBoundingClientRect().right > document.documentElement.clientWidth + 1).map((t) => t.caption?.textContent);
        const footer = document.querySelector("footer.disc");
        const fb = footer?.getBoundingClientRect();
        const attached = [...document.querySelectorAll(".attached h3")].map((h) => h.textContent);
        const hidden = [...document.querySelectorAll(".attached td")].filter((td) => { const s = getComputedStyle(td); return s.visibility === "hidden" || s.display === "none" || td.getBoundingClientRect().width < 4; }).length;
        return { clipped, wide, overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth, footer: !!fb && fb.height > 20 && footer.querySelectorAll("li").length >= 4, attached, hidden };
      });
      ok(`${name} ${paper}: no clipped cell or text`, m.clipped.length === 0, m.clipped);
      ok(`${name} ${paper}: no table wider than the page and no document overflow`, m.wide.length === 0 && m.overflow <= 0, m);
      ok(`${name} ${paper}: all four mandatory disclosures visible`, m.footer);
      ok(`${name} ${paper}: the R15/R16 section is printed, every cell visible`, m.attached.length >= 1 && m.hidden === 0, m);
      const pdf = await page.pdf({ format: paper, printBackground: false });
      const pages = (pdf.toString("latin1").match(/\/Type\s*\/Page[^s]/g) || []).length;
      ok(`${name} ${paper}: PDF generated (${pages} page${pages === 1 ? "" : "s"})`, pdf.subarray(0, 4).toString() === "%PDF" && pages >= 1);
      await ctx.close();
    }
    for (const w of [390, 320]) {
      const { ctx, page } = await newPage({ width: w, height: 844 });
      await page.setContent(html, { waitUntil: "load" });
      const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      ok(`${name} on-screen at ${w}px: no page-level horizontal scroll`, over <= 0, { over });
      await ctx.close();
    }
  }
  ok("no network request of any kind while rendering (local only)", requests.filter((u) => !u.startsWith("about:") && !u.startsWith("data:")).length === 0, requests);

  /* ---------- visual regression ---------- */
  fs.mkdirSync(VIS, { recursive: true });
  const metaPath = path.join(VIS, "baseline.json");
  const meta = fs.existsSync(metaPath) ? JSON.parse(fs.readFileSync(metaPath, "utf8")) : null;
  const shots = {};
  for (const name of BASELINED) {
    const { ctx, page } = await newPage({ width: 794, height: 1123 });
    await page.setContent(fs.readFileSync(path.join(DIR, `${name}.html`), "utf8"), { waitUntil: "load" });
    await page.emulateMedia({ media: "print" });
    shots[name] = await page.screenshot({ fullPage: true });
    await ctx.close();
  }
  if (UPDATE) {
    for (const [n, png] of Object.entries(shots)) fs.writeFileSync(path.join(VIS, `${n}.png`), png);
    fs.writeFileSync(metaPath, JSON.stringify({ chromium: browser.version(), width: 794, media: "print", deviceScaleFactor: 1, specimens: BASELINED, max_diff_ratio: MAX_DIFF_RATIO }, null, 2) + "\n");
    console.log(`baselines written for Chromium ${browser.version()}`);
  } else if (!meta || meta.chromium.split(".")[0] !== major) {
    console.log(`SKIP  visual baselines were taken with Chromium ${meta?.chromium ?? "none"}; this is ${browser.version()}. Not compared (labelled, not counted). Run with --update to rebase.`);
  } else {
    const { ctx, page } = await newPage({ width: 800, height: 600 });
    for (const name of BASELINED) {
      const basePath = path.join(VIS, `${name}.png`);
      if (!fs.existsSync(basePath)) { ok(`${name}: visual baseline present`, false); continue; }
      const r = await page.evaluate(async ([a, b]) => {
        const load = (src) => new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = src; });
        const [x, y] = await Promise.all([load(a), load(b)]);
        if (x.width !== y.width || x.height !== y.height) return { size: [x.width, x.height, y.width, y.height] };
        const px = (img) => { const c = document.createElement("canvas"); c.width = img.width; c.height = img.height; const g = c.getContext("2d"); g.drawImage(img, 0, 0); return g.getImageData(0, 0, c.width, c.height).data; };
        const p = px(x), q = px(y);
        let diff = 0;
        for (let i = 0; i < p.length; i += 4) if (Math.abs(p[i] - q[i]) + Math.abs(p[i + 1] - q[i + 1]) + Math.abs(p[i + 2] - q[i + 2]) > 48) diff++;
        return { diff, total: p.length / 4 };
      }, [`data:image/png;base64,${fs.readFileSync(basePath).toString("base64")}`, `data:image/png;base64,${shots[name].toString("base64")}`]);
      if (r.size) ok(`${name}: print page size unchanged from the baseline`, false, r);
      else ok(`${name}: print matches the visual baseline (${r.diff} of ${r.total} pixels differ, limit ${(MAX_DIFF_RATIO * 100).toFixed(1)}%)`, r.diff / r.total <= MAX_DIFF_RATIO, r);
      if (!r.size && r.diff / r.total > MAX_DIFF_RATIO) fs.writeFileSync(path.join(VIS, `${name}.actual.png`), shots[name]);
    }
    await ctx.close();
  }
  await browser.close();
  console.log(`\npro-risk-print: ${T.passed}/${T.passed + T.failed} passed`);
  process.exit(T.failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
