#!/usr/bin/env node
// Access (#223) in a real Chromium at 1280px, 390px and 200% zoom:
//   1. a signed-out client walks the M1 journey (index → detail → evidence
//      export → rating record → changelog → methodology) with no cookie, no
//      Authorization header, no API key and no request to an auth route, and
//      never meets a refusal;
//   2. every typed refusal renders inline and distinctly beside public
//      content, is announced (role=status), keeps its next step keyboard-
//      reachable and does not scroll sideways;
//   3. a signed-out direct visit to the operator page /dashboard/market-intel/
//      explains it and links /admin/ before its credential field (#135).
// The research pages read dated fixtures today; the public API routes are
// classed in docs/access-classes.md and are not live yet.
//
// Not part of `npm test` (needs _site/ and a browser). CI runs it in the
// "Jekyll site build" job. Locally: bundle exec jekyll build && node test/access-state-a11y.cjs
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");

const T = H.counter();
const ok = T.check;
const REF = JSON.parse(fs.readFileSync(path.join(H.SITE, "assets/fixtures/access/refusals.json"), "utf8")).envelopes;
const VIEWPORTS = [
  { name: "1280px", width: 1280, height: 900 },
  { name: "390px", width: 390, height: 844 },
  { name: "200% zoom", width: 640, height: 450 },
];
const settled = (page, id) => page.waitForFunction((b) => {
  const el = document.getElementById(b);
  return el && !el.hasAttribute("aria-busy") && !el.querySelector('[data-state="loading"]');
}, id, { timeout: 10000 });

async function walk(browser, base, vp) {
  const { ctx, page, errors } = await H.newPage(browser, base, { width: vp.width, height: vp.height });
  const leaks = [], authCalls = [];
  page.on("request", (r) => {
    const h = r.headers();
    if (h.cookie || h.authorization || h["x-api-key"]) leaks.push(r.url());
    if (/\/(api\/)?(auth|account|session|me)\b/.test(new URL(r.url()).pathname)) authCalls.push(r.url());
  });
  await page.goto(base + "/research/");
  await settled(page, "rs-results");
  const first = await page.$eval("#rs-table tbody tr th a", (a) => a.getAttribute("href"));
  await page.goto(base + first);
  await settled(page, "ra-body");
  ok(`${vp.name} walk: detail opens from the index`, !!(await page.$('[data-section="export"]')));
  await page.focus('[data-section="export"] [data-export="csv"]');
  const [dl] = await Promise.all([page.waitForEvent("download", { timeout: 5000 }), page.keyboard.press("Enter")]);
  ok(`${vp.name} walk: evidence export downloads signed-out`, /\.csv$/.test(dl.suggestedFilename()), dl.suggestedFilename());
  const rec = await page.getAttribute(".ra-cite .defi-cite__link", "href");
  await page.goto(base + rec);
  await settled(page, "rr-body");
  ok(`${vp.name} walk: rating record opens`, !!(await page.$('[data-section="record"]')));
  await page.goto(base + "/research/changelog/");
  await settled(page, "rl-body");
  ok(`${vp.name} walk: changelog opens`, (await page.$$("[data-entry]")).length > 0);
  const m = await page.goto(base + "/methodology/");
  ok(`${vp.name} walk: methodology opens`, m && m.status() === 200);
  ok(`${vp.name} walk: no refusal met anywhere on the public journey`, !(await page.$("[data-access-reason]")));
  ok(`${vp.name} walk: no request carried a cookie, Authorization or API key`, !leaks.length, leaks.slice(0, 3));
  ok(`${vp.name} walk: no request to an auth or account route`, !authCalls.length, authCalls.slice(0, 3));
  ok(`${vp.name} walk: no cookies set in the browser`, !(await ctx.cookies()).length, (await ctx.cookies()).map((c) => c.name));
  ok(`${vp.name} walk: no console errors`, !errors.length, errors);
  await ctx.close();
}

async function refusals(browser, base, vp) {
  const { ctx, page, errors } = await H.newPage(browser, base, { width: vp.width, height: vp.height });
  await page.goto(base + "/research/");
  await settled(page, "rs-results");
  await page.addScriptTag({ url: "/assets/js/access-state.js" });
  // Render every envelope inline, below the public table, as a feature would.
  await page.evaluate((envs) => {
    const host = document.createElement("section");
    host.id = "access-host";
    host.innerHTML = envs.map((e, i) => '<div data-case="' + i + '">' + window.DefiAccess.html(e, { feature: "Asset watchlists" }) + "</div>").join("");
    document.getElementById("research-index").appendChild(host);
  }, REF);
  const got = await page.$$eval("#access-host [data-case] > .defi-access", (l) => l.map((d) => ({
    reason: d.dataset.accessReason, role: d.getAttribute("role"), label: d.querySelector("strong").textContent, visible: d.offsetParent !== null,
    link: d.querySelector("a") ? d.querySelector("a").getAttribute("href") : null })));
  ok(`${vp.name} refusals: every envelope renders as its typed reason`, got.length === REF.length && got.every((g, i) => g.reason === REF[i].reason), got.map((g) => g.reason));
  const distinct = new Map(got.map((g) => [g.reason, g.label]));
  ok(`${vp.name} refusals: ${distinct.size} reasons, ${new Set(distinct.values()).size} distinct labels`, distinct.size === 7 && new Set(distinct.values()).size === 7, [...distinct]);
  ok(`${vp.name} refusals: announced (role=status) and visible`, got.every((g) => g.role === "status" && g.visible));
  ok(`${vp.name} refusals: public table still visible beside them`, await page.$eval("#rs-table", (t) => t.offsetParent !== null && t.querySelectorAll("tbody tr").length > 0));
  ok(`${vp.name} refusals: next steps go to sign-in or plans; rate-limit, billing and not-permitted offer none`,
    got.every((g) => (["rate_limited", "billing_unavailable", "not_permitted"].includes(g.reason) ? g.link === null : /^\/(account|pricing)\//.test(g.link || ""))), got.map((g) => [g.reason, g.link]));
  // Keyboard: Tab from the last table control reaches each refusal link in order.
  const links = await page.$$eval("#access-host a", (a) => a.length);
  await page.focus("#access-host");
  await page.evaluate(() => { const h = document.getElementById("access-host"); h.tabIndex = -1; h.focus(); });
  let reached = 0;
  for (let i = 0; i < links; i++) {
    await page.keyboard.press("Tab");
    if (await page.evaluate(() => !!document.activeElement.closest("#access-host .defi-access"))) reached++;
  }
  ok(`${vp.name} refusals: every next-step link reachable by Tab (${links})`, reached === links, reached);
  const focusRing = await page.evaluate(() => getComputedStyle(document.activeElement).outlineStyle !== "none");
  ok(`${vp.name} refusals: focused link shows a focus outline`, focusRing);
  ok(`${vp.name} refusals: no horizontal scroll`, (await H.horizontalOverflow(page)) <= 0, await H.horizontalOverflow(page));
  ok(`${vp.name} refusals: no console errors`, !errors.length, errors);
  await ctx.close();
}

// #135: a signed-out direct visit to the operator page first explains what it
// is and links the admin console; the credential field is never the first
// control of the page content (the layout's own top-bar controls aside).
async function operatorPage(browser, base, vp) {
  const { ctx, page, errors } = await H.newPage(browser, base, { width: vp.width, height: vp.height });
  await ctx.addInitScript(() => { try { localStorage.setItem("defi_onboarding_state", JSON.stringify({ status: "skipped" })); } catch (_) {} });
  await page.goto(base + "/dashboard/market-intel/");
  await page.waitForLoadState("load");
  const r = await page.evaluate(() => {
    const visible = (e) => e.offsetParent !== null && !e.disabled && e.tabIndex >= 0;
    const section = document.querySelector('[aria-labelledby="intel-operator-title"]');
    const content = section && section.parentElement;
    const order = content ? [...content.querySelectorAll("a[href],button,input,select,textarea,[tabindex]")].filter(visible) : [];
    const adminIdx = order.findIndex((e) => e.getAttribute("href") === "/admin/");
    const tokenIdx = order.findIndex((e) => e.id === "intel-admin-token");
    const h = document.getElementById("intel-operator-title");
    const tokenTop = document.getElementById("intel-admin-token")?.getBoundingClientRect().top;
    return { heading: h ? h.textContent.trim() : null, headingAbove: !!h && h.getBoundingClientRect().top < tokenTop,
      first: order[0] ? (order[0].id || order[0].getAttribute("href")) : null, adminIdx, tokenIdx,
      liveMarket: /live market data/i.test(document.querySelector("main").innerText), title: document.title };
  });
  ok(`${vp.name}: operator page: explanation heading above the credential field`, r.heading === "This is an operator page" && r.headingAbove, r);
  ok(`${vp.name}: operator page: the /admin/ link comes before the credential field, which is not the first content control`, r.adminIdx === 0 && r.tokenIdx > r.adminIdx, r);
  ok(`${vp.name}: operator page: titled "Usage telemetry", no "live market data" copy`, /^Usage telemetry/.test(r.title) && !r.liveMarket, r);
  ok(`${vp.name}: operator page: no page errors`, errors.length === 0, errors);
  await ctx.close();
}

(async () => {
  for (const f of ["research/index.html", "assets/js/access-state.js", "assets/fixtures/access/refusals.json"]) H.requireBuilt(f);
  const server = await H.serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  H.runIdentity(browser);
  try {
    for (const vp of VIEWPORTS) {
      console.log(`\n${vp.name}`);
      await walk(browser, base, vp);
      await refusals(browser, base, vp);
      await operatorPage(browser, base, vp);
    }
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${T.passed}/${T.passed + T.failed} passed`);
  process.exit(T.failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
