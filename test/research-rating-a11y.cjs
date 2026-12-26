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
const { touch, smallTargets } = require("./lib/rendered-text.cjs");

const T = H.counter();
const ok = T.check;
const FIX = path.join(H.SITE, "assets/fixtures/research");
const rows = ["fungible", "rwa"].flatMap((c) => JSON.parse(fs.readFileSync(path.join(FIX, `rankings-${c}-2026-12-01.json`), "utf8")).rows);
const byName = (re) => rows.find((r) => re.test(r.name)).asset_id;
const KEL = byName(/^Kelvin Bridged/), AUR = rows.find((r) => r.symbol === "AUR" && !/Bridged/.test(r.name)).asset_id;
const KELROW = rows.find((r) => r.asset_id === KEL);
const FLX = rows.find((r) => r.rating.withheld_reason === "override_withholding").asset_id;
const GONE = fs.readdirSync(path.join(FIX, "assets")).map((f) => f.replace(/\.json$/, "")).find((f) => !Object.keys(JSON.parse(fs.readFileSync(path.join(FIX, "assets", f + ".json"), "utf8")).snapshots || {}).length);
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
const fits = (page, vp) => page.evaluate((w) => document.documentElement.scrollWidth <= w, vp.width);

async function open(browser, base, vp, url, body, route) {
  const { ctx, page, errors } = await H.newPage(browser, base, { width: vp.width, height: vp.height });
  if (route) await ctx.route(route.glob, route.handler);
  await page.goto(base + url);
  await settled(page, body);
  return { ctx, page, errors };
}
const rr = (id, snap) => `/research/rating/?id=${id}&snapshot=${snap}`;
const parent = (page) => page.$eval("[data-rs-crumbs]", (n) => { const a = n.querySelector('[data-crumb="parent"]'); return { name: a && a.textContent, href: a && a.getAttribute("href"), all: n.innerText.replace(/\s+/g, " ") }; });
const escaped = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

async function ratingPages(browser, base, vp) {
  // Current rating, corrected after publication.
  let { ctx, page, errors } = await open(browser, base, vp, rr(KEL, "ds-demo-2026-12-01"), "rr-body");
  const h1 = await page.textContent("#rr-title");
  ok(`${vp.name} KEL current: title names asset and date, never the number`, /Kelvin Bridged AUR rating, 2026-12-01/.test(h1) && !/\d+\/100/.test(await page.title()), [h1, await page.title()]);
  ok(`${vp.name} KEL current: demo label, corrected banner, no superseded banner`, !!(await page.$('#rr-banners [data-state="demo"]')) &&
    !!(await page.$('[data-banner="corrected"]')) && !(await page.$('[data-banner="superseded"]')));
  const corr = await page.$$eval('[data-section="corrections"] li', (l) => l.map((x) => x.innerText));
  ok(`${vp.name} KEL current: the correction is listed with date and what it amends`, corr.length === 1 && /2026-12-03/.test(corr[0]) && /14% to 11%/.test(corr[0]) && /; amends an earlier entry, and both are kept$/.test(corr[0]) && !/tl_/.test(corr[0]), corr);
  // N20: the correction is shown, but the published number stays as published.
  const pub = String(KELROW.rating.value);
  ok(`${vp.name} KEL current: corrected record keeps the published severity`, new RegExp("\\b" + pub + "\\s*/\\s*100").test(await page.$eval("#research-rating", (v) => v.innerText)), pub);
  const meta = await page.$eval(".rr-meta", (d) => d.innerText);
  ok(`${vp.name} KEL current: record lists subject, snapshot, as-of, model, horizon, permalink`, /Asset · Kelvin Bridged AUR/.test(meta) && /ds-demo-2026-12-01/.test(meta) &&
    /asset-2026\.12-demo/.test(meta) && /30 days/.test(meta) && meta.includes(base + rr(KEL, "ds-demo-2026-12-01")), meta);
  ok(`${vp.name} KEL current: the permalink shows its full address, the link itself stays inside the site`, (await page.getAttribute("[data-self]", "href")) === rr(KEL, "ds-demo-2026-12-01"));
  const copy = await page.$eval("#rr-copy", (t) => t.value);
  ok(`${vp.name} KEL current: citation text is the one-line DefiCitation form with links that work elsewhere, and says demo`, new RegExp("^asset rating of Kelvin Bridged AUR: \\d+\\/100 severity, .+; as of 2026-12-01; model asset-2026\\.12-demo; 30-day horizon; (.+; )?" +
    escaped(base + rr(KEL, "ds-demo-2026-12-01")) + "; methodology " + escaped(base) + "\\/methodology\\/#asset-risk; demo data, not market data$").test(copy), copy);
  ok(`${vp.name} KEL current: the whole citation is in view`, await page.$eval("#rr-copy", (t) => t.scrollHeight <= t.clientHeight + 1 && t.scrollWidth <= t.clientWidth));
  const crumb = await parent(page);
  ok(`${vp.name} KEL current: the breadcrumb leads back to the asset at that date`, crumb.name === "Kelvin Bridged AUR" && crumb.href === `/research/asset/?id=${KEL}&as_of=2026-12-01&snapshot=ds-demo-2026-12-01` &&
    crumb.all === "Home › Research › Kelvin Bridged AUR › Rating of 2026-12-01", crumb);
  const cl = await page.$$eval('[data-section="changelog"] li a', (a) => a.map((x) => x.getAttribute("href")));
  ok(`${vp.name} KEL current: related changelog entries link to their anchors`, cl.length >= 2 && cl.every((h) => /^\/research\/changelog\/#cl-/.test(h)), cl);
  ok(`${vp.name} KEL current: link to drivers and evidence for this snapshot`, /as_of=2026-12-01/.test(await page.getAttribute("[data-detail]", "href")));
  ok(`${vp.name} KEL current: load announced`, await H.heard(page, "research-rating", /loaded/));
  ok(`${vp.name} KEL current: no horizontal scroll, no console errors`, (await fits(page, vp)) && !errors.length, errors);
  await ctx.close();

  await copying(browser, base, vp);

  // Superseded rating: keeps its own record, links forward.
  ({ ctx, page, errors } = await open(browser, base, vp, rr(KEL, "ds-demo-2026-11-24"), "rr-body"));
  const sup = await page.$eval('[data-banner="superseded"]', (b) => b.innerText);
  ok(`${vp.name} KEL superseded: says so with both dates`, /Superseded/.test(sup) && /2026-11-24/.test(sup) && /2026-12-01/.test(sup), sup);
  const torn = [];
  for (const width of vp.width < 500 ? [vp.width, 360, 320] : [vp.width]) {
    await page.setViewportSize({ width, height: vp.height });
    torn.push(...await page.$$eval("#research-rating time", (l, w) => l.filter((e) => e.getClientRects().length > 1).map((e) => `${w}: ${e.textContent}`), width));
  }
  await page.setViewportSize({ width: vp.width, height: vp.height });
  ok(`${vp.name} KEL superseded: no date is broken over two lines${vp.width < 500 ? ", also at 360 and 320px" : ""}`, !torn.length && (await page.$$("#research-rating time")).length >= 3, torn);
  ok(`${vp.name} KEL superseded: record keeps its own model version`, /asset-2026\.11-demo/.test(await page.$eval(".rr-meta", (d) => d.innerText)));
  // N20: a later correction (2026-12-03, amending the 2026-12-01 snapshot) never reaches back into this pinned record.
  ok(`${vp.name} KEL superseded: the later correction is not shown on the older record`, !(await page.$('[data-banner="corrected"]')) &&
    (await page.$$('[data-section="corrections"] li')).length === 0 && !/14% to 11%/.test(await page.$eval("#research-rating", (v) => v.innerText)));
  ok(`${vp.name} KEL superseded: announced as superseded`, await H.heard(page, "research-rating", /superseded/));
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

  // The newer record withholds the rating: it is announced as a record, not as a rating.
  ({ ctx, page, errors } = await open(browser, base, vp, rr(FLX, "ds-demo-2026-11-24"), "rr-body"));
  const newer = await page.innerText('[data-banner="superseded"]');
  ok(`${vp.name} superseded by a record without a rating: not called a newer rating`, /^Superseded\. This record is dated 2026-11-24\. A newer record, dated 2026-12-01, has replaced it\. Go to the record of 2026-12-01$/.test(newer), newer);
  await ctx.close();

  // Reviewer-withheld: no number anywhere.
  ({ ctx, page, errors } = await open(browser, base, vp, rr(FLX, "ds-demo-2026-12-01"), "rr-body"));
  const txt = await page.$eval("#research-rating", (v) => v.innerText);
  ok(`${vp.name} withheld: no severity number on the page or in the title`, !/\d+\s*\/\s*100/.test(txt) && !/\/100/.test(await page.title()), txt.slice(0, 300));
  ok(`${vp.name} withheld: status in words, no internal reason code`, !/override_withholding|_/.test(await page.$eval("#rr-body", (b) => b.innerText.replace(/ast_\w+|ds-demo-[\d-]+|asset-[\w.-]+/g, ""))));
  ok(`${vp.name} withheld: a correction naming another asset is not listed behind this rating`, !/Kelvin/.test(await page.$eval('[data-section="changelog"]', (s) => s.innerText)));
  ok(`${vp.name} withheld: outcome block says withheld and why`, !!(await page.$('[data-outcome="no-rating"] [data-state="withheld"]')) &&
    /Missing: The overall rating \(withheld by a reviewer\)/.test(await page.innerText('[data-outcome="no-rating"]')), await page.innerText('[data-outcome="no-rating"]'));
  await ctx.close();

  // No snapshot chosen: not "not found" and no "(none)"; offers the published ratings.
  ({ ctx, page, errors } = await open(browser, base, vp, `/research/rating/?id=${FLX}`, "rr-body"));
  const ch = await page.$eval("#research-rating", (v) => v.innerText);
  ok(`${vp.name} no snapshot: asks to choose, never says not found or (none)`, (await page.textContent("#rr-title")) === "Choose a rating" &&
    !/not found|\(none\)/i.test(ch) && (await page.$$("#rr-body li a")).length === 2, ch.slice(0, 200));
  ok(`${vp.name} no snapshot: the tab and the announcement ask the same`, (await page.title()) === "Choose a rating · Fluxion (demo) · DeFi Scoring" && (await H.heard(page, "research-rating", /^Choose a published rating\.$/)), await page.title());
  const opts = await page.$$eval("#rr-body li a", (l) => l.map((a) => [a.innerText, new URL(a.href).searchParams.get("snapshot")]));
  ok(`${vp.name} no snapshot: newest first, by date and what each one said`, JSON.stringify(opts) === JSON.stringify([
    ["2026-12-01 · Not scored: withheld by a reviewer", "ds-demo-2026-12-01"], ["2026-11-24 · 64/100 severity, High risk", "ds-demo-2026-11-24"]]), opts);
  ok(`${vp.name} no snapshot: the figures are labelled as a demo`, !!(await page.$('#rr-banners [data-state="demo"]')));
  const back = await parent(page);
  ok(`${vp.name} no snapshot: the breadcrumb leads back to the asset`, back.name === "Fluxion" && back.href === `/research/asset/?id=${FLX}`, back);
  ok(`${vp.name} no snapshot: no horizontal scroll, no console errors`, (await fits(page, vp)) && !errors.length, errors);
  await ctx.close();

  // Two ratings of one day, one of them without a recorded outcome: told apart by snapshot, and nothing is said for the other.
  ({ ctx, page, errors } = await open(browser, base, vp, `/research/rating/?id=${AUR}`, "rr-body", { glob: `**/assets/fixtures/research/assets/${AUR}.json`, handler: async (r) => {
    const j = JSON.parse(fs.readFileSync(path.join(FIX, "assets", AUR + ".json"), "utf8")), s = j.snapshots;
    s["2026-11-24"].as_of = s["2026-12-01"].as_of; delete s["2026-11-24"].rating;
    await r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(j) });
  } }));
  const twins = await page.$$eval("#rr-body li", (l) => l.map((x) => x.innerText.replace(/\s+/g, " ").trim()));
  ok(`${vp.name} no snapshot: two ratings of one day are told apart, a missing outcome is not made up`, JSON.stringify(twins) === JSON.stringify([
    "2026-12-01 · 18/100 severity, Low risk Snapshot ds-demo-2026-12-01", "2026-12-01 Snapshot ds-demo-2026-11-24"]), twins);
  await ctx.close();

  if (vp.width < 500) {
    const small = [];
    for (const [u, sel] of [["/research/rating/?id=" + KEL, "#rr-body a"], [rr(KEL, KELROW.rating.snapshot_id), "[data-copy], [data-detail], #rr-body p > a:only-child"]]) {
      const t = await open(touch(browser), base, vp, u, "rr-body");
      small.push(...await smallTargets(t.page, sel));
      await t.ctx.close();
    }
    ok(`${vp.name} touch screen: ratings to choose, copy buttons and the ways on are at least 44px high`, !small.length, small);
  }

  // An asset without any published rating: nothing to choose from, so it does not ask.
  ({ ctx, page, errors } = await open(browser, base, vp, `/research/rating/?id=${GONE}`, "rr-body"));
  ok(`${vp.name} never rated: says there is no published rating, never "choose one below"`, (await page.textContent("#rr-title")) === "Rating not found" && /There is no published rating of /.test(await page.textContent("#rr-body")) &&
    !/choose/i.test(await page.$eval("#research-rating", (v) => v.innerText)) && (await parent(page)).href === `/research/asset/?id=${GONE}`, await page.textContent("#rr-body"));
  await ctx.close();

  // Not found: lists the snapshots that do exist.
  ({ ctx, page, errors } = await open(browser, base, vp, rr(AUR, "ds-demo-1999-01-01"), "rr-body"));
  const nf = await page.$$eval("#rr-body li a", (a) => a.map((x) => x.getAttribute("href")));
  ok(`${vp.name} not found: empty state, title says so, lists the 2 published ratings`, (await page.textContent("#rr-title")) === "Rating not found" &&
    !!(await page.$('#rr-body [data-state="empty"]')) && nf.length === 2 && nf.every((h) => h.includes(AUR)), nf);
  ok(`${vp.name} not found: announced`, await H.heard(page, "research-rating", /not found/));
  ok(`${vp.name} not found: tab title says so, the asset is one step back`, (await page.title()) === "Rating not found · DeFi Scoring" && (await parent(page)).href === `/research/asset/?id=${AUR}`, await parent(page));
  await ctx.close();
  for (const [what, url] of [["no id", "/research/rating/"], ["unknown id", rr("ast_" + "z".repeat(26), "ds-demo-2026-12-01")]]) {
    ({ ctx, page, errors } = await open(browser, base, vp, url, "rr-body"));
    const c = await parent(page);
    ok(`${vp.name} not found, ${what}: no asset in the breadcrumb, a way to the index`, c.name === null && c.all === "Home › Research › Rating record" && !!(await page.$('#rr-body a[href="/research/"]')), c);
    await ctx.close();
  }

  // Unavailable: the fixture fails.
  ({ ctx, page, errors } = await open(browser, base, vp, rr(AUR, "ds-demo-2026-12-01"), "rr-body",
    { glob: "**/assets/fixtures/research/assets/*.json", handler: (r) => r.fulfill({ status: 503, body: "{}" }) }));
  ok(`${vp.name} unavailable: unavailable block with a retry link, announced`, !!(await page.$('#rr-body [data-state="unavailable"] a')) &&
    await H.heard(page, "research-rating", /unavailable/));
  ok(`${vp.name} unavailable: says what could not be loaded, without a status number`, /The rating record could not be loaded\./.test(await page.innerText("#rr-body")) && !/HTTP|503/.test(await page.innerText("#research-rating")), await page.innerText("#rr-body"));
  ok(`${vp.name} unavailable: the tab never says not found, the way back to the asset stays`, (await page.title()) === "Rating record unavailable · DeFi Scoring" && !/not found/i.test(await page.$eval("#research-rating", (v) => v.innerText)) &&
    (await parent(page)).href === `/research/asset/?id=${AUR}`, await page.title());
  await ctx.close();
}

// The two copy buttons: what lands on the clipboard, what is said, where the focus is, and what is left when there is no clipboard.
async function copying(browser, base, vp) {
  const url = rr(KEL, "ds-demo-2026-12-01"), said = (page, what) => page.$eval(`[data-copied="${what}"]`, (o) => (o.getAttribute("role") === "status" ? o.textContent : "no role"));
  let { ctx, page, errors } = await open(browser, base, vp, url, "rr-body");
  await ctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: base });
  for (const [what, want] of [["link", base + url], ["citation", await page.$eval("#rr-copy", (t) => t.value)]]) {
    const small = await page.$eval(`[data-copy="${what}"]`, (b) => { const r = b.getBoundingClientRect(); return r.width < 24 || r.height < 24; });
    await page.focus(`[data-copy="${what}"]`);
    await page.keyboard.press("Enter");
    await page.waitForFunction((w) => document.querySelector(`[data-copied="${w}"]`).textContent, what);
    const got = await page.evaluate(() => navigator.clipboard.readText());
    ok(`${vp.name} copy ${what}: by keyboard, confirmed beside the button, focus stays there`, !small && got === want && (await said(page, what)) === (what === "link" ? "Link copied." : "Citation copied.") &&
      (await page.evaluate(() => document.activeElement.dataset.copy)) === what, { got, said: await said(page, what) });
  }
  ok(`${vp.name} copy: the clipboard holds one thing, so only the last message stays`, (await said(page, "link")) === "");
  ok(`${vp.name} copy: no horizontal scroll, no console errors`, (await fits(page, vp)) && !errors.length, errors);
  await page.evaluate(() => { navigator.clipboard.writeText = () => Promise.reject(new Error("refused")); });
  for (const [what, want] of [["link", base + url], ["citation", await page.$eval("#rr-copy", (t) => t.value)]]) {
    await page.click(`[data-copy="${what}"]`);
    await page.waitForFunction((w) => /^Not copied/.test(document.querySelector(`[data-copied="${w}"]`).textContent), what);
    const sel = await page.evaluate(() => { const a = document.activeElement; return a && a.id === "rr-copy" ? a.value.slice(a.selectionStart, a.selectionEnd) : String(getSelection()); });
    ok(`${vp.name} copy ${what} refused: says so, never "copied", and leaves the text selected`, sel === want && (await said(page, what)) === `Not copied. The ${what} is selected, so you can copy it yourself.`, { sel, said: await said(page, what) });
  }
  ok(`${vp.name} copy refused: no horizontal scroll`, await fits(page, vp));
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
  ok(`${vp.name} changelog filter: count announced`, await H.heard(page, "research-changelog", /1 changes shown/));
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
  ok(`${vp.name} changelog unavailable: block with retry, announced`, !!(await page.$('#rl-body [data-state="unavailable"] a')) && await H.heard(page, "research-changelog", /unavailable/));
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
