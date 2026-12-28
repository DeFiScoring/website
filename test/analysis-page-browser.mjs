// /dashboard/analysis/ (#865) in headless Chromium at 390×844, 320×568 and 1440×900,
// with the real handler behind /api/v1 (test/lib/stress-lab-world.mjs).
//   printf 'pro_shell: true\npro_reports: true\nportfolios_page: true\nstress_lab: true\nanalysis_studio: true\n' > /tmp/flags.yml
//   SITE_CONFIG=_config.yml,/tmp/flags.yml SITE_OUT=/tmp/site-an node scripts/build-site.mjs --target worker
//   SITE_DIR=/tmp/site-an node test/analysis-page-browser.mjs [--shots <dir>]
// Emulated widths and scripted accessibility checks, not a phone or a screen reader.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { world, A, PF, THEIRS } from "./lib/stress-lab-world.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");
const axe = fs.readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");
H.requireBuilt("dashboard/analysis/index.html");
const SHOTS = process.argv.includes("--shots") ? process.argv[process.argv.indexOf("--shots") + 1] : null;
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
const c = H.counter();
const browser = await chromium.launch(H.chromiumLaunchOptions());
const server = await H.serve();
const base = `http://127.0.0.1:${server.address().port}`;

for (const [width, height] of [[390, 844], [320, 568], [1440, 900]]) {
  const at = (n) => `${width}px ${n}`;
  const w = await world();
  const open = async (url, { auth = {}, fake } = {}) => {
    const calls = [];
    const r = await H.newPage(browser, base, { width, height, deviceScaleFactor: SHOTS ? 2 : 1, api: async (u, route) => {
      if (!/^\/api\/v1\/(portfolios|scenarios)/.test(u.pathname)) return route.fulfill({ status: 404, contentType: "application/json", body: "{}" });
      const req = route.request();
      calls.push(req.method() + " " + u.pathname);
      const a = fake?.(u) || await w.api(req.method(), u.pathname + u.search, req.postData(), auth);
      return route.fulfill({ status: a.status, contentType: "application/json", body: JSON.stringify(a.body) });
    } });
    await r.ctx.addInitScript(() => { try { localStorage.setItem("defi_onboarding_state", '{"status":"skipped"}'); } catch { /* storage off */ } });
    await r.page.goto(base + url);
    if (url.startsWith("/dashboard/analysis/")) await r.page.waitForSelector("#as-h");
    return { ...r, calls };
  };
  const root = (p) => p.locator("#an-root").innerText();
  const act = (p, name, value) => p.locator(`[data-action="${name}"]${value ? `[data-value="${value}"]` : ""}`);
  const ran = async (p) => { await act(p, "run-included").click(); await p.waitForFunction(() => document.activeElement.id === "as-review-title"); };
  const audit = async (p, name) => {
    await p.addScriptTag({ content: axe });
    const v = (await p.evaluate(() => window.axe.run("#an-root", { runOnly: ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"] }))).violations;
    const small = await p.evaluate(() => [...document.querySelectorAll("#an-root button, #an-root select, #an-root a")].filter((e) => { const b = e.getBoundingClientRect(); return b.width && (b.height < 44 || b.left < 0 || b.right > innerWidth); }).map((e) => e.outerHTML.slice(0, 90)));
    c.check(at(`${name}: no accessibility violation, no sideways scroll, every control 44 px high and on screen`), !v.length && !small.length && (await H.horizontalOverflow(p)) <= 0, [v.map((x) => [x.id, x.nodes[0].target]), small]);
  };
  const shot = async (p, name) => { if (SHOTS) await p.screenshot({ path: path.join(SHOTS, `${name}-${width}.png`), fullPage: true }); };

  { // no portfolio: the sample, without any request
    const { page, ctx, errors, calls } = await open("/dashboard/analysis/?from=position");
    c.check(at("sample: labelled, and the figures of the sample position"), /invented holdings/.test(await page.locator("#an-note").innerText()) && /sample/i.test(await root(page)) && /0\.8000/.test(await root(page)));
    await ran(page);
    c.check(at("sample: a 15% fall gives 0.6800, and nothing is asked of the server"), /0\.6800/.test(await root(page)) && !calls.length && !errors.length, [calls, errors]);
    c.check(at("one main heading, the studio's title below it"), await page.locator("h1").count() === 1 && await page.locator("h2#as-h").count() === 1);
    await audit(page, "sample"); await shot(page, "sample"); await ctx.close();
  }
  { // from the portfolio page, by keyboard, to a result and back
    const { page, ctx, errors, calls } = await open(`/dashboard/analysis/?from=portfolio&portfolio=${PF}`);
    c.check(at("own portfolio: scope and cutoff first, no figure and no sample"), /2026-06-01/.test(await root(page)) && !/\$/.test(await root(page)) && await page.locator("#an-note").isHidden(), await root(page));
    await page.locator('[data-field="question"]').selectOption(A.GOV);
    await act(page, "run-included").focus();
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.activeElement.id === "as-review-title");
    const t = await root(page);
    c.check(at("own portfolio: hand-worked −$4.50 for the holding of 30"), /−\$4\.50/.test(t) && /not a forecast/.test(t) && !errors.length, [t.slice(0, 900), errors]);
    c.check(at("a token name is text, not markup"), await page.locator("#an-root b").count() === 0 && t.includes("Gov <b>Token</b>"));
    c.check(at("the result says it is done to a screen reader"), /ready\. No charge/i.test(await page.locator("#an-status").textContent()));
    const broken = await page.evaluate(() => [...document.querySelectorAll(".as-exposures li > div:last-child strong, .as-modes strong, .as-modes span")].flatMap((e) => {
      const words = []; // a word or an amount that is drawn on more than one line
      for (const m of e.textContent.matchAll(/\S+/g)) { const r = document.createRange(); r.setStart(e.firstChild, m.index); r.setEnd(e.firstChild, m.index + m[0].length); if (new Set([...r.getClientRects()].map((x) => Math.round(x.top))).size > 1) words.push(m[0]); }
      return words;
    }));
    broken.push(...await page.evaluate(() => [...document.querySelectorAll(".as-mode")].filter((e) => { const b = e.getBoundingClientRect(); return [...e.children].some((x) => { const r = document.createRange(); r.selectNodeContents(x); return r.getBoundingClientRect().right > b.right; }); }).map((e) => e.innerText)));
    c.check(at("no amount and no mode name is broken inside a word or leaves its button"), !broken.length, broken);
    await audit(page, "result"); await shot(page, "result");
    const link = await page.locator("#an-root a[href^='/dashboard/stress-lab/']").getAttribute("href");
    c.check(at("the full run can be opened"), link.includes(`portfolio=${PF}&run=scn_`), link);
    const before = calls.length;
    await page.reload(); await page.waitForSelector("#as-h");
    c.check(at("a reload shows the stored run again and starts none"), /−\$4\.50/.test(await root(page)) && calls.slice(before).every((x) => x.startsWith("GET ")) && w.runs() === 1, calls.slice(before));

    const n = calls.length;
    await act(page, "mode", "hosted").click();
    c.check(at("hosted: not offered, no way to start it, no request"), /Not offered yet/.test(await root(page)) && !(await act(page, "get-quote").count()) && !(await act(page, "start-hosted").count()) && calls.length === n);
    await audit(page, "hosted"); await shot(page, "hosted");
    await act(page, "mode", "connected").click();
    c.check(at("connected: information only"), /does not connect a client/.test(await root(page)) && calls.length === n);
    await audit(page, "connected");
    c.check(at("the page writes no browser storage of its own"), await page.evaluate(() => ![...Object.keys(localStorage), ...Object.keys(sessionStorage)].some((k) => /analysis/i.test(k))));
    await act(page, "leave").click();
    await page.waitForURL("**/dashboard/portfolios/**");
    c.check(at("back goes to the same portfolio"), page.url().endsWith("?portfolio=" + PF), page.url());
    await ctx.close();
  }
  for (const [name, url, opts, want] of [
    ["signed out", `?portfolio=${PF}`, { auth: { sid: null } }, /Sign in/],
    ["somebody else's portfolio", `?portfolio=${THEIRS}`, {}, /not found/i],
    ["the service is down", `?portfolio=${PF}`, { fake: () => ({ status: 503, body: {} }) }, /could not be run/],
  ]) {
    const { page, ctx, errors } = await open("/dashboard/analysis/" + url, opts);
    c.check(at(`${name}: said in words, and the figures are called a sample`), want.test(await page.locator("#an-note").innerText()) && /invented holdings/.test(await page.locator("#an-note").innerText()) && !errors.length, [await page.locator("#an-note").innerText(), errors]);
    await ctx.close();
  }
  { // a run that fails keeps no old figure
    let down = false;
    const { page, ctx } = await open(`/dashboard/analysis/?portfolio=${PF}`, { fake: (u) => (down && u.pathname.endsWith("/run") ? { status: 500, body: {} } : null) });
    await ran(page);
    down = true;
    await ran(page);
    c.check(at("a failed run replaces the earlier figures with words"), !/\$/.test(await page.locator(".as-included").innerText()) && /try again/i.test(await root(page)), await page.locator(".as-included").innerText());
    await ctx.close();
  }
  for (const [from, url] of Object.entries({ position: "portfolio", event: "inbox", flow: "flows", report: "reports" })) {
    const { page, ctx } = await open(`/dashboard/${url}/`);
    const link = page.locator(`a[href="/dashboard/analysis/?from=${from}"]`);
    const seen = await link.isVisible().catch(() => false);
    const box = seen && await link.boundingBox();
    if (seen) await link.click();
    if (seen) await page.waitForSelector("#as-h");
    c.check(at(`${url}: Analyze is there and opens the analysis`), seen && box.height >= 24 && /Back to/.test(await root(page)), [seen, box]);
    await ctx.close();
  }
}
await browser.close();
server.close();
console.log(`\n${c.passed}/${c.passed + c.failed} passed`);
process.exit(c.failed ? 1 : 0);
