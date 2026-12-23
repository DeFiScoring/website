// /dashboard/stress-lab/ (#231) in headless Chromium at 1280 and 390 px, with
// the real handler behind /api/v1 (test/lib/stress-lab-world.mjs).
//   printf 'stress_lab: true\n' > /tmp/flag.yml
//   SITE_CONFIG=_config.yml,/tmp/flag.yml SITE_OUT=/tmp/site-lab node scripts/build-site.mjs
//   SITE_DIR=/tmp/site-lab node test/stress-lab-browser.mjs [--shots <dir>]
// Emulated widths and scripted accessibility checks, not a phone or a screen reader.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { STRESS_SAMPLE } from "../assets/js/pro/stress-lab-sample.js";
import { world, A, PF, BARE, THEIRS } from "./lib/stress-lab-world.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");
const axe = fs.readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");
H.requireBuilt("dashboard/stress-lab/index.html");
const SHOTS = process.argv.includes("--shots") ? process.argv[process.argv.indexOf("--shots") + 1] : null;
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });

const c = H.counter();
const browser = await chromium.launch(H.chromiumLaunchOptions());
const server = await H.serve();
const base = `http://127.0.0.1:${server.address().port}`;

for (const [width, height] of [[1280, 900], [390, 844]]) {
  const open = async (query, w, { auth = {}, fake, slow } = {}) => {
    const r = await H.newPage(browser, base, { width, height, deviceScaleFactor: SHOTS ? 2 : 1, api: async (u, route) => {
      if (!/^\/api\/v1\/(portfolios|scenarios)/.test(u.pathname)) return route.fulfill({ status: 404, contentType: "application/json", body: "{}" });
      const req = route.request();
      const a = fake?.(u, req) || await w.api(req.method(), u.pathname + u.search, req.postData(), auth);
      if (slow?.(u)) await new Promise((ok) => setTimeout(ok, 400));
      return route.fulfill({ status: a.status, contentType: "application/json", body: JSON.stringify(a.body) });
    } });
    await r.ctx.addInitScript(() => { try { localStorage.setItem("defi_onboarding_state", '{"status":"skipped"}'); } catch { /* storage off */ } });
    await r.page.goto(base + "/dashboard/stress-lab/" + query);
    await r.page.waitForFunction(() => !document.getElementById("sl-result").hasAttribute("aria-busy"));
    return r;
  };
  const P = `?portfolio=${PF}`, at = (n) => `${width}px ${n}`;
  const out = (p) => p.locator("#sl-result").innerText();
  const focus = (p) => p.evaluate(() => document.activeElement.id);
  const run = async (p) => { await p.locator("#sl-run").click(); await p.waitForFunction(() => document.querySelector("#sl-result [data-run-status], #sl-result [data-state]:not([data-state=loading])") || !document.getElementById("sl-err").hidden); };
  const audit = async (p, name) => {
    await p.addScriptTag({ content: axe });
    const v = (await p.evaluate(() => window.axe.run("#sl-root", { runOnly: ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"] }))).violations;
    c.check(at(`${name}: no accessibility violation, no sideways scroll`), !v.length && (await H.horizontalOverflow(p)) <= 0, v.map((x) => [x.id, x.nodes[0].target]));
  };
  const shot = async (p, name) => { if (SHOTS) await p.screenshot({ path: path.join(SHOTS, `${name}-${width}.png`), fullPage: true }); };
  const w = await world();

  { // no portfolio: the labelled sample, no request for user data
    const { page, ctx, errors } = await open("", w, { auth: { sid: null } });
    c.check(at("no portfolio: a labelled sample and the settings"), /SAMPLE SCENARIO/i.test(await out(page)) && await page.locator("#sl-form").isVisible() && !errors.length, errors);
    await page.locator("#sl-run").click();
    c.check(at("no portfolio: running asks for one"), /Open one of your portfolios/.test(await page.locator("#sl-err").innerText()));
    await audit(page, "sample"); await shot(page, "sample"); await ctx.close();
  }
  { // signed out with a portfolio link
    const { page, ctx } = await open(P, w, { auth: { sid: null } });
    const t = await out(page);
    c.check(at("signed out: sign-in link and the labelled sample"), /Sign in/.test(t) && /SAMPLE SCENARIO/i.test(t) && await page.locator("#sl-form").isHidden());
    await ctx.close();
  }
  { // a run by keyboard, then the stored link
    const { page, ctx, errors } = await open(P, w, { slow: (u) => u.pathname.endsWith("/run") });
    c.check(at("own portfolio: no sample figure before a run"), /No scenario has been run/.test(await out(page)) && !/\$/.test(await out(page)));
    await page.selectOption("#sl-p-asset_id", A.STB);
    await page.locator("#sl-p-discount-high").focus();
    await page.keyboard.press("Enter");
    await page.waitForSelector("#sl-result [data-state=loading]");
    c.check(at("loading: announced as busy, with no figure"), await page.locator("#sl-result").getAttribute("aria-busy") === "true" && !/\d/.test(await out(page)));
    await page.keyboard.press("Enter"); // a second press while running
    await page.waitForSelector("#sl-result [data-run-status]");
    const t = await out(page);
    c.check(at("result: hand-worked figures with their range"), /\$1,510\.00/.test(t) && /−\$75\.50/.test(t) && /−\$151\.00 to −\$30\.20/.test(t) && !errors.length, t.slice(0, 600));
    c.check(at("result: one stored run after two presses, focus on the result"), w.runs() === 1 && await focus(page) === "sl-result-h", [w.runs(), await focus(page)]);
    c.check(at("disclaimer and horizon show without opening anything"), await page.locator("[data-disclaimer]").isVisible() && await page.getByText("Horizon:").isVisible());
    c.check(at("an amount stays on one line"), await page.locator('#sl-result td[data-label^="Value"]').evaluateAll((els) => els.every((e) => { const r = document.createRange(); r.selectNodeContents(e); return new Set([...r.getClientRects()].map((x) => Math.round(x.top))).size === 1; })));
    c.check(at("a token name is text, not markup"), await page.locator("#sl-root b").count() === 0);
    await audit(page, "result"); await shot(page, "result");
    await page.reload();
    await page.waitForSelector("#sl-result [data-run-status]");
    c.check(at("the link reopens the stored run"), /−\$75\.50/.test(await out(page)) && w.runs() === 1);
    // zoomed text
    await page.evaluate(() => { document.documentElement.style.fontSize = "200%"; });
    c.check(at("200% text: no sideways scroll"), (await H.horizontalOverflow(page)) <= 0);
    await ctx.close();
  }
  { // form errors, missing evidence, nothing affected
    const { page, ctx } = await open(P, w);
    await page.fill("#sl-p-discount", "2");
    await run(page);
    c.check(at("out of bounds: message, field marked and focused, nothing sent"), /must be from 0 to 1/.test(await page.locator("#sl-err").innerText()) && await focus(page) === "sl-p-discount" && await page.locator("#sl-p-discount").getAttribute("aria-invalid") === "true" && w.runs() === 1);
    await audit(page, "form error"); await shot(page, "form-error");
    await page.fill("#sl-p-discount", "0.05");
    await page.selectOption("#sl-p-asset_id", A.DARK);
    await run(page);
    c.check(at("missing evidence: named, no figure"), /a value for Dark/.test(await out(page)) && !/\d/.test(await out(page)), await out(page));
    await audit(page, "missing evidence"); await shot(page, "missing");
    await page.selectOption("#sl-template", "liquidity_withdrawal@1");
    await page.selectOption("#sl-p-asset_id", A.STB);
    await run(page);
    c.check(at("changing scenario redraws its fields; no depth evidence is named"), await page.locator("#sl-p-withdrawal_fraction").count() === 1 && await page.locator("#sl-p-discount").count() === 0 && /market depth for Stable One/.test(await out(page)), await out(page));
    await page.selectOption("#sl-template", "oracle_interruption@1");
    await page.fill("#sl-p-feed_id", "feed-unused");
    await run(page);
    c.check(at("nothing affected: an answer, not an error"), /No holding is affected/.test(await out(page)) && /\$0\.00/.test(await out(page)), await out(page));
    await ctx.close();
  }
  { // refusals from the server
    const say = async (name, query, w2, opts, re, press) => {
      const { page, ctx } = await open(query, w2, opts);
      if (press) await run(page);
      const t = await out(page) + " " + await page.locator("#sl-subject").innerText();
      c.check(at(name), re.test(t) && !/\$/.test(t), t.slice(0, 300));
      await ctx.close();
    };
    await say("free plan: offers the plans", `?portfolio=${w.FREE}`, w, { auth: { sid: "ses_f" } }, /Pro or higher/, true);
    await say("another person's portfolio: not found", `?portfolio=${THEIRS}`, w, {}, /not found/i);
    await say("a stored run is not shown under another portfolio", `${P}&run=scn_${"0".repeat(32)}`, w,
      { fake: (u) => u.pathname.includes("/runs/") && { status: 200, body: { ok: true, run: { ...STRESS_SAMPLE.run, subject: { type: "portfolio", id: BARE } } } } }, /not found/i);
    await say("an unknown stored run: not found", `${P}&run=scn_${"0".repeat(32)}`, w, {}, /not found/i);
    await say("no stored look-through: says so", `?portfolio=${BARE}`, w, {}, /a stored look-through of this portfolio/);
    await say("retired version", P, w, { fake: (u) => u.pathname.endsWith("/run") && { status: 409, body: { error: "template_version_retired" } } }, /was retired/, true);
    await say("server error", P, w, { fake: (u) => u.pathname.endsWith("/run") && { status: 500, body: {} } }, /could not be run/, true);
    const full = await world();
    full.useQuota(1e6);
    await say("daily limit reached", P, full, {}, /Daily limit reached/, true);
    const { page, ctx } = await open("", w, { auth: { env: {} } });
    c.check(at("API switched off: says so and keeps the sample"), /not available right now/.test(await page.locator("#sl-subject").innerText()) && /SAMPLE SCENARIO/i.test(await out(page)) && await page.locator("#sl-form").isHidden());
    await ctx.close();
  }
  { // out-of-date inputs
    w.addHolding();
    const { page, ctx } = await open(P, w);
    await page.selectOption("#sl-p-asset_id", A.STB);
    await run(page);
    c.check(at("holdings changed: labelled out of date"), await page.locator("[data-stale]").isVisible(), await out(page));
    await shot(page, "stale"); await ctx.close();
  }
}
await browser.close();
server.close();
console.log(`\n${c.passed}/${c.passed + c.failed} passed`);
process.exit(c.failed ? 1 : 0);
