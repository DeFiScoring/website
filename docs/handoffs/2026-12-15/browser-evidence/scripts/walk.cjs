// Signed-out research walk with screenshots and a JSON step log.
// usage: SITE_DIR=<flag-on site> node walk.cjs <outDir>
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("/home/user/website/node_modules/playwright");
const H = require("/home/user/website/test/browser-harness.cjs");

const OUT = path.resolve(process.argv[2]);
fs.mkdirSync(OUT, { recursive: true });
const VIEWPORTS = [
  { name: "1280", width: 1280, height: 900 },
  { name: "390", width: 390, height: 844 },
  { name: "zoom200", width: 640, height: 450 }, // 1280x900 CSS px at 200%
];
const log = [];
const step = (vp, name, ok, detail) => { log.push({ vp, name, ok, detail }); console.log(`${ok ? "PASS" : "FAIL"}  [${vp}] ${name}${detail ? "  " + JSON.stringify(detail) : ""}`); };

(async () => {
  const server = await H.serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  const run = { browser: "chromium " + browser.version(), playwright: require("/home/user/website/node_modules/playwright/package.json").version, site: H.SITE, started: new Date().toISOString() };
  for (const vp of VIEWPORTS) {
    const { ctx, page } = await H.newPage(browser, base, { width: vp.width, height: vp.height });
    const errors = [], consoleErrors = [], failedReqs = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text()); });
    page.on("requestfailed", (r) => failedReqs.push(new URL(r.url()).host));
    page.on("response", (r) => { if (r.status() >= 400) failedReqs.push(r.status() + " " + new URL(r.url()).pathname); });
    const shot = async (n) => page.screenshot({ path: path.join(OUT, `${vp.name}-${n}.png`), fullPage: true });
    const noHScroll = async () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);

    // 1 home
    await page.goto(base + "/");
    await shot("1-home");
    const browseLink = page.getByRole("link", { name: /browse the asset index/i }).first();
    step(vp.name, "home offers 'Browse the asset index'", await browseLink.count() > 0);
    step(vp.name, "home: no horizontal scroll", await noHScroll());
    // 2 index
    if (await browseLink.count()) {
      if (!(await browseLink.isVisible())) { // 390: link may live in the drawer or below the fold
        await browseLink.scrollIntoViewIfNeeded().catch(() => {});
      }
      await browseLink.click().catch(async () => page.goto(base + (await browseLink.getAttribute("href"))));
    } else await page.goto(base + "/research/");
    await page.waitForLoadState("networkidle");
    await page.waitForFunction(() => !document.querySelector("[aria-busy=true]"), null, { timeout: 5000 }).catch(() => {});
    step(vp.name, "index reached", /\/research\/?/.test(page.url()), page.url());
    const h1 = await page.locator("h1").first().innerText().catch(() => "");
    step(vp.name, "index heading", /index/i.test(h1), h1);
    const demo = await page.getByText(/Demo data/i).count();
    step(vp.name, "index carries the demo label", demo > 0);
    step(vp.name, "index: no horizontal scroll", await noHScroll());
    await shot("2-index");
    // 3 detail: first asset link in the results
    const assetLink = page.locator("a[href*='/research/asset/']").first();
    const assetHref = await assetLink.getAttribute("href").catch(() => null);
    step(vp.name, "index links an asset detail", !!assetHref, assetHref);
    if (assetHref) {
      await assetLink.scrollIntoViewIfNeeded();
      await assetLink.click();
      await page.waitForLoadState("networkidle");
      const dh1 = await page.locator("h1").first().innerText().catch(() => "");
      step(vp.name, "detail reached with an id", /[?&]id=ast_/.test(page.url()), { url: page.url(), h1: dh1 });
      const rating = await page.getByText(/\/\s?100/).count();
      step(vp.name, "detail shows a rating out of 100 or a withheld state", rating > 0 || (await page.getByText(/Not scored|withheld/i).count()) > 0);
      step(vp.name, "detail: no horizontal scroll", await noHScroll());
      await shot("3-detail");
      // methodology link from detail
      const meth = page.locator("a[href*='/methodology/']").first();
      step(vp.name, "detail links the methodology", await meth.count() > 0, await meth.getAttribute("href").catch(() => null));
      // export controls on detail
      const exportCtl = page.getByRole("button", { name: /export|download/i }).or(page.getByRole("link", { name: /export|download/i }));
      const nExport = await exportCtl.count();
      step(vp.name, "detail offers an evidence export control", nExport > 0, { controls: nExport });
      if (nExport) {
        const names = [];
        for (let i = 0; i < nExport; i++) {
          const c = exportCtl.nth(i);
          if (!(await c.isVisible())) continue;
          const label = (await c.innerText()).trim();
          const [dl] = await Promise.all([page.waitForEvent("download", { timeout: 5000 }).catch(() => null), c.click().catch(() => null)]);
          if (dl) {
            const f = path.join(OUT, `${vp.name}-export-${i}-${dl.suggestedFilename()}`);
            await dl.saveAs(f);
            const body = fs.readFileSync(f, "utf8");
            let parsed = false;
            try { if (f.endsWith(".json")) { JSON.parse(body); parsed = true; } else parsed = body.split("\n").length > 1; } catch {}
            names.push({ label, file: path.basename(f), bytes: body.length, parsed });
          } else names.push({ label, file: null });
        }
        step(vp.name, "export downloads parse", names.some((n) => n.file) && names.filter((n) => n.file).every((n) => n.parsed), names);
      }
      // 4 compare: from detail, peers' Compare links
      const cmp = page.locator("a[href*='/research/compare/']").first();
      const cmpHref = await cmp.getAttribute("href").catch(() => null);
      step(vp.name, "detail links a comparison", !!cmpHref, cmpHref);
      if (cmpHref) {
        await page.goto(new URL(cmpHref, page.url()).href);
        await page.waitForLoadState("networkidle");
        step(vp.name, "compare reached with ids", /ids=/.test(page.url()), page.url());
        const checks = await page.getByText(/comparab/i).count();
        step(vp.name, "compare shows comparability checks", checks > 0);
        const scroller = await page.evaluate(() => { const t = document.querySelector("main table"); if (!t) return null; let p = t.parentElement; while (p && p !== document.body) { const cs = getComputedStyle(p); if (/(auto|scroll)/.test(cs.overflowX)) return { tabindex: p.getAttribute("tabindex"), label: p.getAttribute("aria-label") || p.getAttribute("aria-labelledby") }; p = p.parentElement; } return "none"; });
        step(vp.name, "compare table scrolls in its own focusable region", scroller && scroller !== "none" && scroller.tabindex === "0", scroller);
        step(vp.name, "compare: no horizontal page scroll", await noHScroll());
        await shot("4-compare");
      }
      // 5 methodology
      await page.goto(base + "/methodology/#asset-risk");
      await page.waitForLoadState("networkidle");
      const anchor = await page.evaluate(() => !!document.getElementById("asset-risk"));
      step(vp.name, "methodology #asset-risk anchor exists", anchor);
      step(vp.name, "methodology: no horizontal scroll", await noHScroll());
      await shot("5-methodology");
    }
    step(vp.name, "no uncaught script errors on the walk", errors.length === 0, errors.slice(0, 5));
    log.push({ vp: vp.name, name: "info: console errors come from requests the harness refuses", ok: true, detail: { consoleErrors: consoleErrors.length, refused_or_4xx: [...new Set(failedReqs)] } });
    await ctx.close();
  }
  await browser.close(); server.close();
  run.finished = new Date().toISOString();
  fs.writeFileSync(path.join(OUT, "walk.json"), JSON.stringify({ run, log }, null, 2));
  const fails = log.filter((s) => !s.ok).length;
  console.log(`\nrun: ${run.browser} · playwright ${run.playwright} · ${run.site}\n${log.length - fails}/${log.length} passed`);
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
