#!/usr/bin/env node
// Live mode of the signed-out research pages (#217, #218, #219, #220) in
// Chromium: the built pages with window.DEFI_RESEARCH_LIVE, their /api/v1
// requests answered by the real handlers over synthetic data
// (test/lib/research-live-world.mjs). Widths 320, 390, 768 and 1280.
//
// Checked on each page: the served figures are on screen, no demo label or
// fixture appears, what is not served is said to be missing, nothing prints
// undefined/null/NaN, and the page never scrolls sideways.
//
// Needs a built site and a browser: npm run build && node test/research-live-a11y.cjs
// SHOTS=<dir> also writes one screenshot per page and width.
"use strict";
const path = require("node:path");
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");
const T = H.counter(), ok = T.check;
const VPS = [320, 390, 768, 1280].map((width) => ({ name: width + "px", width, height: width < 700 ? 844 : 900 }));
const JUNK = /\bundefined\b|\bnull\b|\bNaN\b|\bInfinity\b|\[object Object\]/;

async function common(o, vp, label) {
  const r = await o.page.evaluate(() => ({
    text: document.querySelector("main").innerText, sw: document.documentElement.scrollWidth,
    demo: !!document.querySelector('main [data-state="demo"]'), h1: document.querySelectorAll("h1").length,
  }));
  const junk = JUNK.exec(r.text);
  ok(`${vp.name} ${label}: no sideways scroll`, r.sw <= vp.width, r.sw);
  ok(`${vp.name} ${label}: no undefined, null or NaN on the page`, !junk, junk && r.text.slice(Math.max(0, junk.index - 60), junk.index + 40));
  ok(`${vp.name} ${label}: no demo label and no fixture request`, !r.demo && !o.seen.some((s) => s.startsWith("FIXTURE")), o.seen);
  ok(`${vp.name} ${label}: one h1, no page error`, r.h1 === 1 && o.errors.length === 0, o.errors);
  if (process.env.SHOTS) await o.page.screenshot({ path: path.join(process.env.SHOTS, `${label.replace(/\W+/g, "-")}-${vp.width}.png`), fullPage: true });
  return r.text;
}

const idle = (page, sel) => page.waitForFunction((s) => {
  const e = document.querySelector(s);
  return e && !e.hasAttribute("aria-busy") && e.innerHTML.trim() !== "" && !e.querySelector('[data-state="loading"]');
}, sel, { timeout: 10000 });
const peersDone = (page) => page.waitForFunction(() => !document.querySelector("#ra-peers[aria-busy]"), null, { timeout: 5000 });

async function run(browser, base, W, vp) {
  async function open(url, { rated = false, fault, staleAfterSeconds } = {}) {
    const seen = [];
    const api = async (u, route) => {
      const p = u.pathname + u.search;
      seen.push(p);
      const a = fault ? { headers: { "content-type": "application/json" }, ...fault } : await W.answer(p, { rated, staleAfterSeconds });
      return route.fulfill({ status: a.status, headers: a.headers, body: a.text });
    };
    const { ctx, page, errors } = await H.newPage(browser, base, { width: vp.width, height: vp.height, api });
    page.on("request", (r) => { if (r.url().includes("/assets/fixtures/")) seen.push("FIXTURE " + r.url()); });
    await ctx.addInitScript(() => { window.DEFI_RESEARCH_LIVE = true; });
    await page.goto(base + url);
    return { ctx, page, errors, seen };
  }

  let o = await open("/research/");
  await idle(o.page, "#rs-results");
  let text = await common(o, vp, "index");
  const rows = await o.page.$$eval("#rs-table tbody tr", (t) => t.map((x) => x.dataset.asset));
  ok(`${vp.name} index: served rows in served order`, rows.length >= 5 && rows[0] === W.ranked, rows);
  ok(`${vp.name} index: capitalization shown with its date`, /\$10,500,000/.test(text) && /as of 2026-11-02/.test(text));
  ok(`${vp.name} index: a rating that was not read is not shown as "Not scored"`,
    !/Not scored/.test(await o.page.innerText("#rs-table")) && (await o.page.$$('[data-rating="not-listed"]')).length === rows.length);
  ok(`${vp.name} index: coverage is not stated, never a made-up count`, /Not stated/i.test(text) && !/\d+ of \d+ rated/.test(text));
  ok(`${vp.name} index: the filters that need ratings are off`,
    await o.page.isDisabled("#rs-band") && await o.page.isDisabled("#rs-status") && !(await o.page.$('#rs-table [data-key="severity"] button')));
  ok(`${vp.name} index: no staleness is claimed when the API sets no limit`, !(await o.page.$('#rs-banners [data-state="stale"]')));
  // Keyboard only: search, then open the asset.
  await o.page.focus("#rs-q");
  await o.page.keyboard.type("PL0");
  await o.page.keyboard.press("Enter");
  await o.page.waitForFunction(() => document.querySelectorAll("#rs-table tbody tr").length === 1, null, { timeout: 5000 }).catch(() => {});
  ok(`${vp.name} index: searching by ticker finds the asset`, (await o.page.$$("#rs-table tbody tr")).length === 1);
  await o.page.focus('#rs-table th a[href^="/research/asset/"]');
  await o.page.keyboard.press("Enter");
  await o.page.waitForURL(/\/research\/asset\//, { timeout: 5000 });
  await idle(o.page, "#ra-body");
  ok(`${vp.name} journey: Enter opens that asset`, new URL(o.page.url()).searchParams.get("id") === W.ranked);
  await o.ctx.close();

  o = await open("/research/", { staleAfterSeconds: 86400 });
  await idle(o.page, "#rs-results");
  ok(`${vp.name} index: a snapshot the API calls stale is marked, and no demo label appears`,
    !!(await o.page.$('#rs-banners [data-state="stale"]')) && !(await o.page.$('main [data-state="demo"]')));
  await o.ctx.close();

  o = await open("/research/asset/?id=" + W.ranked);
  await idle(o.page, "#ra-body"); await peersDone(o.page);
  text = await common(o, vp, "asset unrated");
  ok(`${vp.name} asset unrated: rank and capitalization shown`, /#1/.test(text) && /\$10,500,000/.test(text));
  ok(`${vp.name} asset unrated: says no rating is published, with nothing to cite or export`,
    /No rating of this asset has been published/.test(text) && !(await o.page.$("[data-citation], [data-section=export]")));
  ok(`${vp.name} asset unrated: peers and the rest of the timeline are said to be missing`,
    /comparable assets is not served yet/.test(text) && /evidence events are not served yet/.test(text), text.slice(-600));
  await o.ctx.close();

  o = await open("/research/asset/?id=" + W.ranked, { rated: true });
  await idle(o.page, "#ra-body"); await peersDone(o.page);
  text = await common(o, vp, "asset rated");
  ok(`${vp.name} asset rated: rating, permalink and rating record shown`, /risk severity/i.test(text) && !/\bP\d+D\b/.test(text) &&
    !!(await o.page.$("[data-permalink]")) && !!(await o.page.$(`a.defi-cite__link[href*="${W.ratingSnapshots[1]}"]`)));
  ok(`${vp.name} asset rated: a licence-withheld value is named, not blank`,
    /Withheld under licence/i.test(await o.page.evaluate(() => document.querySelector("main").textContent)));
  const links = await o.page.$$eval("[data-export-file]", (a) => a.map((x) => x.getAttribute("href")));
  ok(`${vp.name} asset rated: both export links name this snapshot`, links.length === 2 && links.every((h) => h.includes(W.ratingSnapshots[1])), links);
  const title = await o.page.title();
  ok(`${vp.name} asset rated: the title carries no figure and no demo label`, !/\/100|severity|demo/i.test(title), title);
  await o.ctx.close();

  o = await open(`/research/rating/?id=${W.ranked}&snapshot=${W.ratingSnapshots[0]}`, { rated: true });
  await idle(o.page, "#rr-body");
  await common(o, vp, "rating record");
  ok(`${vp.name} rating record: the older rating is marked superseded with a link forward`, !!(await o.page.$(`[data-forward][href*="${W.ratingSnapshots[1]}"]`)));
  ok(`${vp.name} rating record: the title does not say demo`, !/demo/i.test(await o.page.title()), await o.page.title());
  await o.ctx.close();

  for (const [label, url] of [["compare", `/research/compare/?ids=${W.ranked},${W.withheld}`], ["changelog", "/research/changelog/"]]) {
    o = await open(url);
    await o.page.waitForSelector('main [data-state="unavailable"]', { timeout: 10000 });
    text = await common(o, vp, label);
    ok(`${vp.name} ${label}: said to be not served, with no figures`, /not served yet/.test(text) && !/\$\d/.test(text), text.slice(0, 600));
    await o.ctx.close();
  }

  for (const [label, fault] of [["503", { status: 503, text: "{}" }], ["malformed", { status: 200, text: '{"data":' }]]) {
    o = await open("/research/", { fault });
    await idle(o.page, "#rs-results");
    await common(o, vp, `index API ${label}`);
    ok(`${vp.name} index API ${label}: unavailable with a retry, no table`,
      !!(await o.page.$('#rs-results [data-state="unavailable"] a')) && !(await o.page.$("#rs-table")));
    await o.ctx.close();
  }
}

(async () => {
  H.requireBuilt("research/index.html");
  const { buildResearchLive } = await import("./lib/research-live-world.mjs");
  const W = await buildResearchLive();
  const server = await H.serve();
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  try {
    await Promise.all(VPS.map((vp) => run(browser, `http://127.0.0.1:${server.address().port}`, W, vp)));
  } finally { await browser.close(); server.close(); }
  console.log(`\n${T.passed}/${T.passed + T.failed} passed`);
  process.exit(T.failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
