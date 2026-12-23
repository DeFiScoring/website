#!/usr/bin/env node
// The research pages in live mode, in a real browser over the real /api/v1
// handlers (#217, #218, #220): test/research-live.mjs checks the data, this
// checks what a reader sees. Live mode is switched on by this suite only; no
// page sets it. Chromium emulation at 320, 390, 768, 1280 px and 200% zoom, not
// device or assistive-technology evidence.
//
// Needs a built site and a browser, so it is not part of `npm test`:
//   npm run build && node --no-warnings test/research-live-a11y.cjs
"use strict";

const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");

const T = H.counter();
const ok = T.check;
const VIEWPORTS = [
  { name: "320px", width: 320, height: 568 }, { name: "390px", width: 390, height: 844 }, { name: "768px", width: 768, height: 1024 },
  { name: "1280px", width: 1280, height: 800 }, { name: "200% zoom", width: 640, height: 400 },
];
const settled = (page, id) => page.waitForFunction((b) => {
  const el = document.getElementById(b);
  return el && !el.closest('[aria-busy="true"]') && !el.querySelector('[data-state="loading"], [aria-busy="true"]') && el.textContent.trim();
}, id, { timeout: 15000 });
// Text no reader should ever see: a value that was missing or not text.
const LEAK = /\[object Object\]|\bundefined\b|\bnull\b|\bNaN\b/;

(async () => {
  H.requireBuilt("research/index.html");
  const at = (f) => import(pathToFileURL(path.join(__dirname, f)).href);
  const { researchLiveWorld } = await at("lib/research-live-world.mjs");
  const { handleV1 } = await at("../worker/handlers/v1/index.js");
  const { w, pub, CLOCK } = await researchLiveWorld();
  const answer = (u) => handleV1(new Request("https://live.invalid" + u.pathname + u.search), { HEALTH_DB: w.db }, { now: () => CLOCK });
  const api = async (u, route) => {
    const res = await answer(u);
    return route.fulfill({ status: res.status, contentType: res.headers.get("content-type"), body: await res.text() });
  };
  const ranking = await (await answer(new URL("https://x/api/v1/rankings/fungible?include=all"))).json();
  const unrated = ranking.data[1].subject.subject_id;

  const server = await H.serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  const open = async (vp, url, body, handler = api) => {
    const s = await H.newPage(browser, base, { width: vp.width, height: vp.height, api: handler });
    await s.ctx.addInitScript(() => { window.DEFI_RESEARCH_LIVE = true; });
    await s.page.goto(base + url);
    await settled(s.page, body);
    s.text = await s.page.$eval("main", (m) => m.innerText);
    s.common = async (label) => {
      ok(`${vp.name} ${label}: no missing value leaks into the text`, !LEAK.test(s.text), (s.text.match(new RegExp(".{0,60}(" + LEAK.source + ").{0,40}")) || [])[0]);
      ok(`${vp.name} ${label}: no demo wording in live mode`, !(await s.page.$('[data-state="demo"]')) && !/invented|demo fixture/i.test(s.text));
      const w0 = await s.page.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.clientWidth]);
      ok(`${vp.name} ${label}: no horizontal page scroll, no script error`, w0[0] <= w0[1] && !s.errors.length, [w0, s.errors]);
    };
    return s;
  };
  const RATED = `/research/asset/?id=${w.ranked}`;

  try {
    for (const vp of VIEWPORTS) {
      let s = await open(vp, "/research/", "rs-results");
      const ids = await s.page.$$eval("#rs-table tbody tr", (r) => r.map((x) => x.dataset.asset));
      ok(`${vp.name} index: every served row, in the served order`, JSON.stringify(ids) === JSON.stringify(ranking.data.map((r) => r.subject.subject_id)), ids);
      const held = await s.page.$eval(`tr[data-asset="${w.withheld}"]`, (r) => r.innerText);
      ok(`${vp.name} index: the withheld row gives its reason in words and no figure`, /disagree beyond tolerance/.test(held) && !/\$\d/.test(held), held);
      ok(`${vp.name} index: no rated share is claimed`, /Rated share not available/.test(s.text) && !/\d+ of \d+ rated/.test(s.text));
      ok(`${vp.name} index: unknown coverage is not printed as 0%`, !/\b0%/.test(s.text));
      // Keyboard only: find an asset, open it.
      await s.page.focus("#rs-q"); await s.page.keyboard.type("PL2"); await s.page.keyboard.press("Enter");
      await s.page.waitForFunction(() => document.querySelectorAll("#rs-table tbody tr").length === 1);
      ok(`${vp.name} index: a keyboard search narrows the list, is announced and is in the URL`, /1 of \d+ assets match/.test(await s.page.textContent("#rs-count")) && /q=PL2/.test(s.page.url()));
      await s.common("index"); await s.ctx.close();

      s = await open(vp, RATED, "ra-body");
      ok(`${vp.name} rated asset: severity, scale and model are shown`, /\/100 risk severity/.test(s.text) && s.text.includes("protocol-token-risk"), s.text.slice(0, 600));
      ok(`${vp.name} rated asset: the timeline and peers say they are not available, not empty`, /timeline is not available/.test(s.text) && /Peer groups are not available/.test(s.text) && !/Nothing has been recorded/.test(s.text));
      ok(`${vp.name} rated asset: the driver text fits a model with no weights`, /does not publish a contribution per dimension/.test(s.text) && !/No dimension has enough evidence/.test(s.text) && !/weight × severity/.test(s.text));
      ok(`${vp.name} rated asset: a value withheld by licence is named and its zero status is not shown`, /Withheld under the source licence/.test(s.text) && !/Observed zero/.test(s.text));
      ok(`${vp.name} rated asset: nothing on the page credits demo fixtures`, !/fixtures/.test(s.text));
      ok(`${vp.name} rated asset: both exports are named links, reachable by keyboard, at least 24px high`, (await s.page.$$eval("[data-export-link]", (a) => a.map((x) => [x.tabIndex, x.getBoundingClientRect().height >= 24, /^Download (JSON|CSV) evidence for /.test(x.textContent)].join()))).join(";") === "0,true,true;0,true,true");
      const links = await s.page.$$eval("#ra-dims-table tbody tr", (r) => r.map((x) => [...x.querySelectorAll("a.rs-id")].map((l) => l.hash)));
      ok(`${vp.name} rated asset: evidence links are unique per dimension and all resolve`, links.flat().length > 0 && links.every((l) => new Set(l).size === l.length) &&
        await s.page.evaluate((l) => l.every((h) => document.getElementById(h.slice(1))), links.flat()));
      ok(`${vp.name} rated asset: the snapshot is not called historical`, !(await s.page.$('[data-banner="historical"]')));
      ok(`${vp.name} rated asset: no link without a target`, !(await s.page.$('main a[href=""], main a[href="null"]')));
      await s.common("rated asset"); await s.ctx.close();

      s = await open(vp, `/research/asset/?id=${unrated}`, "ra-body");
      ok(`${vp.name} unrated asset: says no rating is published, and blames no reviewer`, /No rating has been published for this asset/.test(s.text) && !/\b0%/.test(s.text) && !/reviewer withholds/.test(s.text) && !/\/100 risk severity/.test(s.text));
      await s.common("unrated asset"); await s.ctx.close();

      s = await open(vp, `/research/rating/?id=${w.ranked}&snapshot=${pub.snapshot_id}`, "rr-body");
      ok(`${vp.name} rating: shown as published, title without a number or "demo"`, /\/100 severity/.test(s.text) && !/demo|\/100/.test(await s.page.title()), await s.page.title());
      await s.common("rating"); await s.ctx.close();

      s = await open(vp, `/research/compare/?ids=${w.ranked},${unrated}`, "rc-body");
      ok(`${vp.name} compare: says it is not available yet`, /not available from the live service yet/.test(s.text), s.text.slice(0, 400));
      await s.common("compare"); await s.ctx.close();
    }

    const vp = VIEWPORTS[1];
    let s = await open(vp, `/research/asset/?id=${w.tomb}`, "ra-body");
    ok("retired identifier: the banner links the successor", /This identifier is retired/.test(s.text) && !!(await s.page.$('[data-banner="tombstoned"] a[href*="ast_"]')), s.text.slice(0, 300));
    await s.common("retired identifier"); await s.ctx.close();
    s = await open(vp, "/research/asset/?id=ast_00000000000000000000000000", "ra-body");
    ok("unknown identifier: not found, not an outage", /Asset not found/.test(await s.page.textContent("#ra-title")) && !(await s.page.$('[data-state="unavailable"]')));
    await s.common("unknown identifier"); await s.ctx.close();
    s = await open(vp, "/research/asset/?symbol=PL0", "ra-body");
    ok("ticker: lists the matching asset instead of choosing", (await s.page.$$(".ra-disambig li")).length === 1);
    await s.common("ticker"); await s.ctx.close();

    // Interrupted: the service answers with a web page, then recovers on retry.
    let down = true;
    const flaky = (u, route) => (down ? route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title>Home</title>" }) : api(u, route));
    for (const [url, body] of [["/research/", "rs-results"], [RATED, "ra-body"], ["/research/asset/?symbol=PL0", "ra-body"]]) {
      down = true;
      s = await open(vp, url, body, flaky);
      ok(`interrupted ${url.split("=")[0]}: unavailable with a retry, never empty or demo`, !!(await s.page.$('[data-state="unavailable"]')) && !(await s.page.$('[data-state="demo"], [data-state="empty"], table')));
      down = false;
      await s.page.click('#' + body + ' a:has-text("Try again")');
      await s.page.waitForLoadState("load"); await settled(s.page, body);
      ok(`interrupted ${url.split("=")[0]}: the retry recovers`, !(await s.page.$('#' + body + ' > [data-state="unavailable"]')));
      await s.ctx.close();
    }

    // The demo index at the widths between phone and desktop (overflowed at 768 and 800).
    for (const width of [761, 768, 800, 834, 900, 901, 1024]) {
      const p = await H.newPage(browser, base, { width, height: 900 });
      await p.page.goto(base + "/research/"); await settled(p.page, "rs-results");
      ok(`demo index at ${width}px: no horizontal page scroll`, (await H.horizontalOverflow(p.page)) <= 0, await H.horizontalOverflow(p.page));
      await p.ctx.close();
    }

    // Control: without the switch the page is the labelled demo and asks no API.
    const d = await H.newPage(browser, base, { width: 1280, height: 800, api });
    const seen = []; d.page.on("request", (r) => seen.push(new URL(r.url()).pathname));
    await d.page.goto(base + "/research/"); await settled(d.page, "rs-results");
    ok("control: by default the page is labelled demo and never loads the live module or a ranking", !!(await d.page.$('[data-state="demo"]')) && !seen.some((p) => /research-live|\/api\/v1\/rankings/.test(p)), seen);
    await d.ctx.close();
  } finally { await browser.close(); server.close(); }
  console.log(`\n${T.passed}/${T.passed + T.failed} passed`);
  process.exit(T.failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
