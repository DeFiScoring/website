#!/usr/bin/env node
// Rating permalink and changelog pages (#220) in a real Chromium at 1280px,
// 390px and 200% zoom: every state renders and is announced, superseded and
// corrected ratings say so without rewriting the record, withheld ratings show
// no number anywhere, changelog anchors and ?type= deep links work, and the
// citation is keyboard-operable with no horizontal scroll.
//
// Not part of `npm test` (needs a built site and a browser). CI runs it in the
// tests.yml site build job. Locally: npm run build && node test/research-rating-a11y.cjs
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");

const T = H.counter();
const ok = T.check;
const FIX = path.join(H.SITE, "assets/fixtures/research");
const rows = ["fungible", "rwa"].flatMap((c) => JSON.parse(fs.readFileSync(path.join(FIX, `rankings-${c}-2026-12-01.json`), "utf8")).rows);
const byName = (re) => rows.find((r) => re.test(r.name)).asset_id;
const KEL = byName(/^Kelvin Bridged/), AUR = rows.find((r) => r.symbol === "AUR" && !/Bridged/.test(r.name)).asset_id;
const KELROW = rows.find((r) => r.asset_id === KEL);
const FLX = rows.find((r) => r.rating.withheld_reason === "override_withholding").asset_id;
const CL = JSON.parse(fs.readFileSync(path.join(FIX, "changelog.json"), "utf8")).entries;

const VIEWPORTS = [
  { name: "1280px", width: 1280, height: 900 },
  { name: "390px", width: 390, height: 844 },
  { name: "200% zoom", width: 640, height: 450 },
];
const settled = (page, id) => page.waitForFunction((b) => {
  const el = document.getElementById(b);
  return el && !el.hasAttribute("aria-busy") && !el.querySelector('[data-state="loading"]');
}, id, { timeout: 10000 });
const live = (page, view) => page.evaluate((v) => (document.querySelector("#" + v + " [data-defi-live]") || {}).textContent || "", view);
const fits = (page, vp) => page.evaluate((w) => document.documentElement.scrollWidth <= w, vp.width);

async function open(browser, base, vp, url, body, route) {
  const { ctx, page, errors } = await H.newPage(browser, base, { width: vp.width, height: vp.height });
  if (route) await ctx.route(route.glob, route.handler);
  await page.goto(base + url);
  await settled(page, body);
  return { ctx, page, errors };
}
const rr = (id, snap) => `/research/rating/?id=${id}&snapshot=${snap}`;

async function ratingPages(browser, base, vp) {
  // Current rating, corrected after publication.
  let { ctx, page, errors } = await open(browser, base, vp, rr(KEL, "ds-demo-2026-12-01"), "rr-body");
  const h1 = await page.textContent("#rr-title");
  ok(`${vp.name} KEL current: title names asset and date, never the number`, /Kelvin Bridged AUR rating, 2026-12-01/.test(h1) && !/\d+\/100/.test(await page.title()), [h1, await page.title()]);
  ok(`${vp.name} KEL current: demo label, corrected banner, no superseded banner`, !!(await page.$('#rr-banners [data-state="demo"]')) &&
    !!(await page.$('[data-banner="corrected"]')) && !(await page.$('[data-banner="superseded"]')));
  const corr = await page.$$eval('[data-section="corrections"] li', (l) => l.map((x) => x.innerText));
  ok(`${vp.name} KEL current: the correction is listed with date and what it amends`, corr.length === 1 && /2026-12-03/.test(corr[0]) && /14% to 11%/.test(corr[0]) && /amends/.test(corr[0]), corr);
  // N20: the correction is shown, but the published number stays as published.
  const pub = String(KELROW.rating.value);
  ok(`${vp.name} KEL current: corrected record keeps the published severity`, new RegExp("\\b" + pub + "\\s*/\\s*100").test(await page.$eval("#research-rating", (v) => v.innerText)), pub);
  const meta = await page.$eval(".rr-meta", (d) => d.innerText);
  ok(`${vp.name} KEL current: record lists subject, snapshot, as-of, model, horizon, permalink`, /Asset · Kelvin Bridged AUR/.test(meta) && /ds-demo-2026-12-01/.test(meta) &&
    /asset-2026\.12-demo/.test(meta) && /30 days/.test(meta) && /\/research\/rating\/\?id=/.test(meta), meta);
  const copy = await page.$eval("#rr-copy", (t) => t.value);
  ok(`${vp.name} KEL current: citation text is the one-line DefiCitation form`, /^asset rating of Kelvin Bridged AUR: \d+\/100 severity, .+; as of 2026-12-01; model asset-2026\.12-demo; 30-day horizon; \/research\/rating\//.test(copy), copy);
  const cl = await page.$$eval('[data-section="changelog"] li a', (a) => a.map((x) => x.getAttribute("href")));
  ok(`${vp.name} KEL current: related changelog entries link to their anchors`, cl.length >= 2 && cl.every((h) => /^\/research\/changelog\/#cl-/.test(h)), cl);
  ok(`${vp.name} KEL current: link to drivers and evidence for this snapshot`, /as_of=2026-12-01/.test(await page.getAttribute("[data-detail]", "href")));
  ok(`${vp.name} KEL current: load announced`, /loaded/.test(await live(page, "research-rating")));
  ok(`${vp.name} KEL current: no horizontal scroll, no console errors`, (await fits(page, vp)) && !errors.length, errors);
  await ctx.close();

  // Superseded rating: keeps its own record, links forward.
  ({ ctx, page, errors } = await open(browser, base, vp, rr(KEL, "ds-demo-2026-11-24"), "rr-body"));
  const sup = await page.$eval('[data-banner="superseded"]', (b) => b.innerText);
  ok(`${vp.name} KEL superseded: says so with both dates`, /Superseded/.test(sup) && /2026-11-24/.test(sup) && /2026-12-01/.test(sup), sup);
  ok(`${vp.name} KEL superseded: record keeps its own model version`, /asset-2026\.11-demo/.test(await page.$eval(".rr-meta", (d) => d.innerText)));
  // N20: a later correction (2026-12-03, amending the 2026-12-01 snapshot) never reaches back into this pinned record.
  ok(`${vp.name} KEL superseded: the later correction is not shown on the older record`, !(await page.$('[data-banner="corrected"]')) &&
    (await page.$$('[data-section="corrections"] li')).length === 0 && !/14% to 11%/.test(await page.$eval("#research-rating", (v) => v.innerText)));
  ok(`${vp.name} KEL superseded: announced as superseded`, /superseded/.test(await live(page, "research-rating")));
  // Keyboard: Tab reaches the forward link and Enter follows it.
  let reached = false;
  for (let i = 0; i < 30 && !reached; i++) { await page.keyboard.press("Tab"); reached = await page.evaluate(() => document.activeElement && document.activeElement.hasAttribute("data-forward")); }
  ok(`${vp.name} KEL superseded: forward link reachable by keyboard`, reached);
  if (reached) {
    await page.keyboard.press("Enter");
    await page.waitForURL(/snapshot=ds-demo-2026-12-01/);
    await settled(page, "rr-body");
    ok(`${vp.name} KEL superseded: Enter opens the newer rating`, !(await page.$('[data-banner="superseded"]')));
  }
  await ctx.close();

  // Reviewer-withheld: no number anywhere.
  ({ ctx, page, errors } = await open(browser, base, vp, rr(FLX, "ds-demo-2026-12-01"), "rr-body"));
  const txt = await page.$eval("#research-rating", (v) => v.innerText);
  ok(`${vp.name} withheld: no severity number on the page or in the title`, !/\d+\s*\/\s*100/.test(txt) && !/\/100/.test(await page.title()), txt.slice(0, 300));
  ok(`${vp.name} withheld: status in words, no internal reason code`, !/override_withholding|_/.test(await page.$eval("#rr-body", (b) => b.innerText.replace(/ast_\w+|ds-demo-[\d-]+|asset-[\w.-]+/g, ""))));
  ok(`${vp.name} withheld: a correction naming another asset is not listed behind this rating`, !/Kelvin/.test(await page.$eval('[data-section="changelog"]', (s) => s.innerText)));
  ok(`${vp.name} withheld: outcome block says withheld and why`, !!(await page.$('[data-outcome="no-rating"] [data-state="withheld"]')) && /withheld by a reviewer/.test(txt));
  await ctx.close();

  // No snapshot chosen: not "not found" and no "(none)"; offers the published ratings.
  ({ ctx, page, errors } = await open(browser, base, vp, `/research/rating/?id=${FLX}`, "rr-body"));
  const ch = await page.$eval("#research-rating", (v) => v.innerText);
  ok(`${vp.name} no snapshot: asks to choose, never says not found or (none)`, (await page.textContent("#rr-title")) === "Choose a rating" &&
    !/not found|\(none\)/i.test(ch) && (await page.$$("#rr-body li a")).length === 2, ch.slice(0, 200));
  await ctx.close();

  // Not found: lists the snapshots that do exist.
  ({ ctx, page, errors } = await open(browser, base, vp, rr(AUR, "ds-demo-1999-01-01"), "rr-body"));
  const nf = await page.$$eval("#rr-body li a", (a) => a.map((x) => x.getAttribute("href")));
  ok(`${vp.name} not found: empty state, title says so, lists the 2 published ratings`, (await page.textContent("#rr-title")) === "Rating not found" &&
    !!(await page.$('#rr-body [data-state="empty"]')) && nf.length === 2 && nf.every((h) => h.includes(AUR)), nf);
  ok(`${vp.name} not found: announced`, /not found/.test(await live(page, "research-rating")));
  await ctx.close();

  // Unavailable: the fixture fails.
  ({ ctx, page, errors } = await open(browser, base, vp, rr(AUR, "ds-demo-2026-12-01"), "rr-body",
    { glob: "**/assets/fixtures/research/assets/*.json", handler: (r) => r.fulfill({ status: 503, body: "{}" }) }));
  ok(`${vp.name} unavailable: unavailable block with a retry link, announced`, !!(await page.$('#rr-body [data-state="unavailable"] a')) &&
    /unavailable/.test(await live(page, "research-rating")));
  await ctx.close();
}

async function changelogPages(browser, base, vp) {
  let { ctx, page, errors } = await open(browser, base, vp, "/research/changelog/", "rl-body");
  const ids = await page.$$eval("[data-entry]", (l) => l.map((x) => x.id));
  const sorted = CL.slice().sort((a, b) => (a.date < b.date ? 1 : -1)).map((e) => e.id);
  ok(`${vp.name} changelog: all ${CL.length} entries, newest first, each with its anchor id`, JSON.stringify(ids) === JSON.stringify(sorted), ids);
  ok(`${vp.name} changelog: demo label and feed link`, !!(await page.$('#rl-banners [data-state="demo"]')) &&
    (await page.getAttribute("[data-feed]", "href")) === "/assets/fixtures/research/changelog-feed.json" &&
    !!(await page.$('link[rel="alternate"][type="application/feed+json"]')));
  ok(`${vp.name} changelog: entries are headings with a date`, (await page.$$eval("[data-entry] h2 time", (t) => t.length)) === CL.length);
  ok(`${vp.name} changelog: no horizontal scroll, no console errors`, (await fits(page, vp)) && !errors.length, errors);
  // Keyboard filter: focus the select, choose "Correction".
  await page.focus("#rl-type");
  await page.selectOption("#rl-type", "correction");
  await page.waitForURL(/\?type=correction/);
  await settled(page, "rl-body");
  const f = await page.$$eval("[data-entry]", (l) => l.map((x) => x.dataset.type));
  ok(`${vp.name} changelog ?type=correction: filtered list, URL updated, focus kept on the filter`, f.length === 1 && f[0] === "correction" &&
    (await page.evaluate(() => document.activeElement.id)) === "rl-type", f);
  ok(`${vp.name} changelog filter: count announced`, /1 changes shown/.test(await live(page, "research-changelog")));
  await page.goBack();
  await settled(page, "rl-body");
  ok(`${vp.name} changelog: Back restores all entries`, (await page.$$eval("[data-entry]", (l) => l.length)) === CL.length);
  await ctx.close();

  // Filter with no match.
  ({ ctx, page, errors } = await open(browser, base, vp, "/research/changelog/?type=policy", "rl-body"));
  ok(`${vp.name} changelog ?type=policy: empty state names the filter and offers All changes`, /No policy change/.test(await page.$eval("#rl-body", (b) => b.innerText)) &&
    (await page.getAttribute('#rl-body [data-state="empty"] a', "href")) === "/research/changelog/" && (await page.$eval("#rl-type", (s) => s.value)) === "policy");
  await ctx.close();

  // Deep link to an anchor: that entry is focused and targeted.
  const target = CL.find((e) => e.type === "correction").id;
  ({ ctx, page, errors } = await open(browser, base, vp, "/research/changelog/#" + target, "rl-body"));
  ok(`${vp.name} changelog #anchor: the linked entry receives focus`, (await page.evaluate(() => document.activeElement.id)) === target);
  await ctx.close();

  // Unavailable.
  ({ ctx, page, errors } = await open(browser, base, vp, "/research/changelog/", "rl-body",
    { glob: "**/changelog.json", handler: (r) => r.fulfill({ status: 500, body: "{}" }) }));
  ok(`${vp.name} changelog unavailable: block with retry, announced`, !!(await page.$('#rl-body [data-state="unavailable"] a')) && /unavailable/.test(await live(page, "research-changelog")));
  await ctx.close();

  // Empty: no entries at all.
  ({ ctx, page, errors } = await open(browser, base, vp, "/research/changelog/", "rl-body",
    { glob: "**/changelog.json", handler: (r) => r.fulfill({ status: 200, contentType: "application/json", body: '{"entries":[]}' }) }));
  ok(`${vp.name} changelog empty: says nothing has been recorded, no filter`, !!(await page.$('#rl-body [data-state="empty"]')) && !(await page.$("#rl-type")));
  await ctx.close();
}

async function citationInContext(browser, base, vp) {
  // The citation on the asset detail opens with the keyboard and links to the permalink.
  const { ctx, page, errors } = await open(browser, base, vp, `/research/asset/?id=${AUR}`, "ra-body");
  const sum = ".ra-cite [data-citation] summary";
  await page.focus(sum);
  await page.keyboard.press("Enter");
  const full = await page.$eval(".ra-cite .defi-cite__full", (s) => ({ text: s.innerText, shown: s.offsetParent !== null }));
  ok(`${vp.name} detail citation: Enter expands the full citation`, full.shown && /model asset-2026\.12-demo/.test(full.text) && /as of 2026-12-01/.test(full.text), full);
  const href = await page.getAttribute(".ra-cite .defi-cite__link", "href");
  ok(`${vp.name} detail citation: record link names the snapshot`, href === rr(AUR, "ds-demo-2026-12-01"), href);
  const peers = await page.$$eval('[data-section="peers"] [data-peer]', (l) => l.map((li) => !!li.querySelector("[data-citation] a.defi-cite__link")));
  ok(`${vp.name} detail peers: every peer rating is cited`, peers.length > 0 && peers.every(Boolean), peers);
  ok(`${vp.name} detail citation: no horizontal scroll, no console errors`, (await fits(page, vp)) && !errors.length, errors);
  await ctx.close();
}

(async () => {
  for (const f of ["research/rating/index.html", "research/changelog/index.html", "assets/js/rating-citation.js"]) H.requireBuilt(f);
  const server = await H.serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  try {
    for (const vp of VIEWPORTS) {
      console.log(`\n${vp.name}`);
      await ratingPages(browser, base, vp);
      await changelogPages(browser, base, vp);
      await citationInContext(browser, base, vp);
    }
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${T.passed}/${T.passed + T.failed} passed`);
  process.exit(T.failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
