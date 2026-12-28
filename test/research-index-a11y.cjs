#!/usr/bin/env node
// Public asset index (#217) in a real Chromium, at 320, 390, 1280 and 1440px.
//
// Signed out, no API except what each case serves. The demo fixtures are the
// default source; cases that need a state the fixtures do not show (slow,
// failed, empty, stale, an API order that differs from rank) replace the
// fixture or switch the page to live mode and answer /api/v1/rankings/*.
//
// Not part of `npm test` (needs a built site and a browser). CI runs it in the
// tests.yml site build job. Locally: npm run build && node test/research-index-a11y.cjs
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");

const T = H.counter();
const ok = T.check;
const FIX = JSON.parse(fs.readFileSync(path.join(H.SITE, "assets/fixtures/research/rankings-fungible-2026-12-01.json"), "utf8"));
const COHORTS = JSON.parse(fs.readFileSync(path.join(H.SITE, "assets/fixtures/research/index.json"), "utf8")).cohorts.map((c) => c.label);
// The last two are the frames #759 names: the narrowest phone and the desktop.
const VPS = [{ name: "1280px", width: 1280, height: 900 }, { name: "390px", width: 390, height: 844 },
  { name: "320px", width: 320, height: 568 }, { name: "1440px", width: 1440, height: 900 }];

async function open(browser, base, vp, url, { route, live, init } = {}) {
  const { ctx, page, errors } = await H.newPage(browser, base, { width: vp.width, height: vp.height, api: route && route.api });
  if (route && route.fixture) await ctx.route("**/assets/fixtures/research/rankings-*", route.fixture);
  if (live) await ctx.addInitScript(() => { window.DEFI_RESEARCH_LIVE = true; });
  if (init) await ctx.addInitScript(init);
  await page.goto(base + url);
  return { ctx, page, errors };
}
const settled = (page) => page.waitForFunction(() => {
  const r = document.getElementById("rs-results");
  return r && !r.hasAttribute("aria-busy") && r.innerHTML.trim() !== "";
}, null, { timeout: 10000 });
// A narrow screen folds the lists to filter by behind one button.
const unfold = async (page) => { if (await page.isVisible('#rs-fold[aria-expanded="false"]')) await page.click("#rs-fold"); };
const rowIds = (page) => page.$$eval("#rs-table tbody tr", (trs) => trs.map((tr) => tr.dataset.asset));
const liveText = (page) => page.evaluate(() => (document.querySelector("#research-index [data-defi-live]") || {}).textContent || "");
const fits = async (page, vp) => {
  const w = await page.evaluate(() => document.documentElement.scrollWidth);
  return { ok: w <= vp.width, w };
};

async function loaded(browser, base, vp) {
  const { ctx, page, errors } = await open(browser, base, vp, "/research/");
  await settled(page);
  ok(`${vp.name}: loads signed-out with no onboarding dialog or wallet prompt`,
    !(await page.$("#defi-ob:not([hidden])")) && !(await page.isVisible("text=Connect a wallet").catch(() => false)));
  ok(`${vp.name}: default order is the published rank order`,
    JSON.stringify(await rowIds(page)) === JSON.stringify(FIX.rows.slice(0, 25).map((r) => r.asset_id)));
  const read = (sel) => page.$eval(sel, (el) => ({ text: el.innerText.replace(/\s+/g, " "), visible: el.offsetParent !== null, open: el.open, top: Math.round(el.getBoundingClientRect().top + scrollY) }));
  const strip = await read("#rs-strip"), firstRow = await page.$eval("#rs-table tbody tr", (r) => ({ top: Math.round(r.getBoundingClientRect().top + scrollY), height: Math.round(r.getBoundingClientRect().height),
    rating: Math.round(r.querySelector('[data-label="Risk severity"] .rs-band').getBoundingClientRect().bottom + scrollY) }));
  ok(`${vp.name}: snapshot date, universe, both coverage figures, model and corrections in one line above the table`,
    strip.visible && !strip.open && strip.top < firstRow.top &&
    strip.text.startsWith("Snapshot 2026-12-01 · 30 assets ranked · 27 of 30 rated, 98.1% of cohort capitalization · model asset-2026.12-demo · 1 correction Details"), strip.text);
  await page.focus("#rs-strip summary");
  await page.keyboard.press("Enter");
  const opened = (await read("#rs-strip")).text;
  ok(`${vp.name}: the snapshot line opens by keyboard to the tie policy, the correction and what the figures cover`,
    /Ranks are distinct; equal capitalization is ordered by asset ID/.test(opened) && !!(await page.$('#rs-strip a[href="/methodology/#ranking"]')) &&
    /Correction 2026-12-03 KEL bridge exposure corrected/.test(opened) && opened.includes(FIX.snapshot.universe_note) && opened.includes(FIX.snapshot.coverage.note) && /There is no rating across cohorts/.test(opened), opened);
  await page.keyboard.press("Enter");
  const demo = await read('#rs-banners [data-state="demo"]'), partial = await read('#rs-banners [data-state="partial"]');
  ok(`${vp.name}: the demo label and what it means are in view without opening anything`, demo.visible && !demo.open &&
    demo.text.includes("Demo data · Invented assets and figures, not market data. Nothing here is a live rating."), demo);
  ok(`${vp.name}: so is how many assets have no rating`, partial.visible && !partial.open && partial.text.includes("Partial · 3 of 30 assets have no overall rating."), partial);
  await page.click('#rs-banners [data-state="demo"] summary');
  const more = (await read('#rs-banners [data-state="demo"]')).text;
  ok(`${vp.name}: the demo notice opens to the date of the sample data set; no internal data set name in the notices or the snapshot line`,
    /sample data set dated 2026-12-01/.test(more) && !/ds-demo|fixture/i.test(await page.evaluate(() => document.getElementById("rs-banners").textContent + document.getElementById("rs-strip").textContent)), more);
  await page.click('#rs-banners [data-state="demo"] summary');
  // 320 by 568 is the smallest phone: its words take more lines on a shorter screen, so the first rating is on the second one.
  const screens = vp.width < 390 ? 2 : 1;
  ok(`${vp.name}: the first rating is on the ${screens === 1 ? "first" : "second"} screen at the latest`, firstRow.rating > firstRow.top + 30 && (vp.width < 760 ? firstRow.rating : firstRow.top + firstRow.height) <= vp.height * screens, firstRow);
  const tall = await page.$$eval("#rs-table tbody tr", (r) => r.map((x) => Math.round(x.getBoundingClientRect().height)));
  ok(`${vp.name}: rows stay short enough to compare several at once`, Math.max(...tall) <= (vp.width < 760 ? 260 : 150), tall);
  ok(`${vp.name}: downloads come after the list and its pages`, await page.evaluate(() => { const y = (id) => document.getElementById(id).getBoundingClientRect(); return y("rs-export").top >= y("rs-pager").bottom && y("rs-export").height > 0; }));
  const cells = await page.$$eval("#rs-table tbody tr", (trs) => trs.map((tr) => {
    const sev = tr.querySelector('[data-label="Risk severity"]'), cap = tr.querySelector('[data-label="Circulating cap"]');
    return { id: tr.dataset.asset, sevText: sev.innerText, sevTime: !!sev.querySelector("time"), nameLink: tr.querySelector("th a").getAttribute("href"), links: [...tr.querySelectorAll("a")].map((a) => a.getAttribute("href")), cite: !!sev.querySelector("[data-citation] a.defi-cite__link[href^='/research/rating/?id=ast_']"),
      capText: cap.innerText, capTime: !!cap.querySelector("time"), rank: tr.querySelector('[data-label="Rank"]').innerText, asset: tr.querySelector("th").innerText };
  }));
  ok(`${vp.name}: every rating cell is dated and cited (#220); the asset page is linked once per row, from the name`,
    cells.every((c) => c.sevTime && c.cite && c.nameLink === `/research/asset/?id=${c.id}&as_of=2026-12-01` && c.links.filter((h) => h.startsWith("/research/asset/")).length === 1), cells[0]);
  const sevHead = await page.$eval('#rs-table th[data-key="severity"]', (th) => ({ shown: th.offsetParent !== null, scale: th.querySelector(".rs-scale").getBoundingClientRect().width }));
  sevHead.named = await page.locator('#rs-table th[data-key="severity"]').getByRole("button", { name: "Risk severity (0–100, higher = more risk)", exact: true }).count();
  const intro = await page.$eval(".rs-lede", (p) => ({ text: p.innerText, bottom: p.getBoundingClientRect().bottom + scrollY }));
  ok(`${vp.name}: what the number means is said in the intro and once in the table: ${vp.width < 760 ? "in the full name of a short sort button" : "in the visible severity header"}; each rated row keeps its /100`,
    /risk severity from 0 to 100: higher means more risk/i.test(intro.text) && intro.bottom < vp.height && (vp.width < 760 ? sevHead.scale <= 1 : sevHead.scale > 60) &&
    sevHead.shown && sevHead.named === 1 && cells.every((c) => !/more risk/i.test(c.sevText)) &&
    cells.filter((c) => /^(Risk severity\s+)?\d+\/100/i.test(c.sevText)).length === 23, [sevHead, intro, cells[0].sevText]);
  if (vp.width < 760) {
    const sorts = await page.$$eval("#rs-table thead .rs-sort", (l) => l.map((b) => Math.round(b.getBoundingClientRect().top)));
    ok(`${vp.name}: the sort buttons take ${vp.width < 390 ? "two lines at most" : "one line"}`, sorts.length === 3 && new Set(sorts).size <= (vp.width < 390 ? 2 : 1), sorts);
  }
  const lines = await page.$$eval("#rs-table .defi-cite__links", (l) => l.map((e) => ({ text: e.innerText.replace(/\s+/g, " "), tops: [...e.querySelectorAll("a, .defi-cite__tail")].map((x) => Math.round(x.getBoundingClientRect().bottom)) })));
  ok(`${vp.name}: a citation's two links and the dot between them share one line`, lines.length === cells.length &&
    lines.every((l) => /^Rating record.* · Methodology/.test(l.text) && l.tops.length === 3 && Math.max(...l.tops) - Math.min(...l.tops) <= 1), lines.slice(0, 3));
  ok(`${vp.name}: every priced cap cell exposes its as-of`, cells.filter((c) => /\$/.test(c.capText)).every((c) => c.capTime));
  const flx = cells.find((c) => /Fluxion/.test(c.asset));
  ok(`${vp.name}: withheld row shows a reason and no severity number`,
    flx && /Not scored/.test(flx.sevText) && /reviewer/.test(flx.sevText) && !/\/100/.test(flx.sevText), flx);
  const tbl = cells.find((c) => /Tessera/.test(c.asset));
  ok(`${vp.name}: partially assessed row says so, with its reason`, tbl && /Partially assessed/.test(tbl.sevText) && /required dimension/i.test(tbl.sevText), tbl);
  ok(`${vp.name}: tied ranks are marked`, cells.filter((c) => /tied/.test(c.rank)).length === 2);
  const kel = cells.filter((c) => /KEL ·/.test(c.asset));
  ok(`${vp.name}: duplicate ticker disambiguated by identifier`, kel.length === 2 && kel.every((c) => /shared by another asset/.test(c.asset)) &&
    kel[0].asset !== kel[1].asset, kel.map((c) => c.asset));
  const stale = cells.find((c) => /Tallow Market/.test(c.asset));
  ok(`${vp.name}: stale cap is labelled Stale with its date`, stale && /Stale/.test(stale.capText) && /2026-11-27/.test(stale.capText), stale);
  ok(`${vp.name}: result count announced in the live region`, await H.heard(page, "research-index", /30 assets, showing 1–25 \(page 1 of 2\)/), await liveText(page));
  const f = await fits(page, vp);
  ok(`${vp.name}: no horizontal page scroll`, f.ok, f.w);
  if (vp.width < 760) {
    const more = page.locator("#rs-table tbody tr").first().locator("details.rs-more summary");
    ok(`${vp.name}: secondary columns are in an expandable row`, await more.isVisible());
    await more.click();
    const about = await page.locator("#rs-table tbody tr").first().locator("details.rs-more").innerText();
    ok(`${vp.name}: expanded row shows confidence, what the share of inputs is of, and the identifier`, /Confidence\s*High/.test(about) && /Inputs covered\s*96% of the model's inputs/.test(about) && about.includes(FIX.rows[0].asset_id), about);
  } else {
    const legend = await page.$eval(".rs-legend", (p) => ({ text: p.innerText, shown: p.offsetParent !== null, href: p.querySelector("a").getAttribute("href") }));
    const heads = await page.$$eval("#rs-table thead th", (t) => t.map((x) => x.innerText.trim().toLowerCase()));
    ok(`${vp.name}: the two columns that need a word have it above the table, with the way to the method`, legend.shown && /^Confidence is how sure the model is/.test(legend.text) && /Inputs covered is the share of the model's inputs/.test(legend.text) &&
      legend.href === "/methodology/#asset-risk" && heads.includes("confidence") && heads.includes("inputs covered") && !heads.includes("coverage"), [legend, heads]);
  }

  // Page 2 holds the unranked row with its reason and no number.
  await page.click("#rs-pager a[data-page='2']");
  await settled(page);
  const last = await page.$eval("#rs-table tbody tr:last-child", (tr) => ({ rank: tr.querySelector('[data-label="Rank"]').innerText, cap: tr.querySelector('[data-label="Circulating cap"]').innerText }));
  ok(`${vp.name}: unranked row on page 2 shows a reason and no rank or cap number`,
    /Unranked/.test(last.rank) && /supply is not published/.test(last.rank) && !/\d/.test(last.rank.replace(/Unranked/, "")) && !/\$/.test(last.cap), last);
  ok(`${vp.name}: paging moves focus to the table and updates the URL`,
    (await page.evaluate(() => document.activeElement && document.activeElement.id)) === "rs-table" && /page=2/.test(page.url()));
  ok(`${vp.name}: no page errors`, errors.length === 0, errors);
  await ctx.close();
}

async function chainFilter(browser, base, vp) {
  const { ctx, page } = await open(browser, base, vp, "/research/");
  await settled(page);
  await unfold(page);
  await page.focus("#rs-chain");
  await page.selectOption("#rs-chain", { label: "Demo chain 990002" });
  await settled(page);
  const ids = await rowIds(page), f = await fits(page, vp);
  ok(`${vp.name}: choosing a chain narrows the rows at once, is in the address and the page still fits`, ids.length === 3 && await page.evaluate(() => document.activeElement.id) === "rs-chain" && new URL(page.url()).searchParams.get("chain") === "eip155:990002" && await H.heard(page, "research-index", /3 of 30 assets match/) && f.ok, { ids, url: page.url(), f });
  await page.reload();
  await settled(page);
  ok(`${vp.name}: reload keeps the chain filter`, (await rowIds(page)).join() === ids.join() && await page.inputValue("#rs-chain") === "eip155:990002", page.url());
  await page.goto(base + "/research/?chain=eip155:1");
  await settled(page);
  ok(`${vp.name}: a chain in the link that no asset here is on is shown by name, with a way to clear it`, (await rowIds(page)).length === 0 && await page.$eval("#rs-chain", (s) => s.selectedOptions[0].textContent) === "Ethereum" && /clear/i.test(await page.innerText("#rs-results")), await page.innerText("#rs-results"));
  await ctx.close();
}

// Every select applies when it changes, and nothing chosen or typed is lost on
// the way; the button is for the typed text. A class or chain that the next list
// does not have is cleared, and the count line says so.
async function filters(browser, base, vp) {
  const { ctx, page } = await open(browser, base, vp, "/research/");
  const params = () => Object.fromEntries(new URL(page.url()).searchParams);
  const count = () => page.$eval("#rs-count", (e) => ({ text: e.innerText.trim(), shown: e.offsetParent !== null }));
  const pick = async (sel, value) => { await unfold(page); await page.focus(sel); await page.selectOption(sel, value); await settled(page); };
  await settled(page);
  if (vp.width < 760) await folded(page, vp);
  await pick("#rs-band", "high");
  const bands = await page.$$eval("#rs-table tbody tr", (trs) => trs.map((tr) => /High risk/.test(tr.querySelector('[data-label="Risk severity"]').innerText)));
  ok(`${vp.name} filters: a severity band applies as soon as it is chosen, focus stays on it`, params().band === "high" && bands.length > 0 && bands.every(Boolean) &&
    await page.evaluate(() => document.activeElement.id) === "rs-band" && /^\d+ of 30 assets match\.$/.test((await count()).text), { params: params(), bands, count: await count() });
  await page.focus("#rs-q");
  await page.keyboard.type("a");
  await pick("#rs-status", "rated");
  ok(`${vp.name} filters: typed text not yet searched for is applied with the next choice, not dropped`, params().q === "a" && params().status === "rated" && params().band === "high" &&
    await page.inputValue("#rs-q") === "a", params());
  await pick("#rs-asof", "2026-11-24");
  ok(`${vp.name} filters: another date keeps band, status and text`, JSON.stringify(params()) === JSON.stringify({ cohort: "fungible", as_of: "2026-11-24", band: "high", status: "rated", q: "a" }), params());

  await page.goto(base + "/research/?class=bridged&chain=eip155:990002&band=low&status=rated");
  await settled(page);
  await pick("#rs-cohort", "rwa");
  let c = await count();
  ok(`${vp.name} filters: another cohort keeps band and status, clears a class and chain it does not have, and says so`,
    JSON.stringify(params()) === JSON.stringify({ cohort: "rwa", band: "low", status: "rated" }) && c.shown && c.text.endsWith("Class and chain filters cleared: not available in this cohort.") &&
    await H.heard(page, "research-index", /Class and chain filters cleared: not available in this cohort\./), [params(), c]);
  await pick("#rs-band", "");
  c = await count();
  ok(`${vp.name} filters: the note goes with the next choice`, /assets?( match)?\.$/.test(c.text) && !/cleared/.test(c.text), c);
  await page.goto(base + "/research/?class=defi-token");
  await settled(page);
  await pick("#rs-cohort", "rwa");
  c = await count();
  ok(`${vp.name} filters: a class the other cohort has is kept`, params().class === "defi-token" && (await rowIds(page)).length === 1 && await page.inputValue("#rs-class") === "defi-token" && !/cleared/.test(c.text), [params(), c]);

  await page.goto(base + "/research/");
  await settled(page);
  await page.fill("#rs-q", "aur");
  ok(`${vp.name} search: the button for the typed text says Search`, (await page.innerText('#rs-filters button[type="submit"]')).trim() === "Search");
  await page.click('#rs-filters button[type="submit"]');
  await settled(page);
  await page.click('#rs-filters button[type="submit"]');
  await settled(page);
  const searched = params().q;
  await page.goBack();
  await settled(page);
  ok(`${vp.name} search: pressing Search again does not add a step to go back over`, searched === "aur" && !new URL(page.url()).search && await page.inputValue("#rs-q") === "", page.url());

  // A miss says what was looked for, where, and what the search covers.
  const miss = async (url) => { await page.goto(base + url); await settled(page); return (await page.innerText("#rs-results")).replace(/\s+/g, " "); };
  const address = "0x1111111111111111111111111111111111111111";
  let m = await miss(`/research/?q=${address}`);
  ok(`${vp.name} no match: names the search, the list and its date, and says addresses are not covered`,
    m.includes(`No asset matches "${address}" in Fungible tokens, snapshot 2026-12-01. Search covers name, ticker and ast_ identifier, not contract addresses.`), m);
  m = await miss("/research/?cohort=nft&q=zzzz&band=severe");
  ok(`${vp.name} no match: names the other filters and the identifiers of that list`, /No asset matches "zzzz" and the other filters in NFT collections .*Search covers name, ticker and col_ identifier/.test(m), m);
  m = await miss("/research/?band=severe&class=native");
  ok(`${vp.name} no match: without a search it speaks of the filters only`, /No asset matches the filters in Fungible tokens, snapshot 2026-12-01\./.test(m) && !/Search covers/.test(m), m);
  m = await miss(`/research/?q=${encodeURIComponent("<img src=x>")}`);
  ok(`${vp.name} no match: a search is shown as text`, m.includes('No asset matches "<img src=x>"') && !(await page.$("#rs-results img")), m);
  // A word the fixed lists do not have: they show their "all" choice, never a
  // blank, and the message names the word. A class nobody has stays selected.
  m = await miss("/research/?band=purple&status=%3Cb%3Erate&class=lp_token");
  const lists = await page.$$eval("#rs-class, #rs-band, #rs-status", (l) => l.map((e) => e.selectedIndex < 0 ? "blank" : e.options[e.selectedIndex].value || e.options[e.selectedIndex].text));
  ok(`${vp.name} no match: a mistyped band and status leave no blank list, a class nobody has stays chosen`, JSON.stringify(lists) === '["lp_token","All bands","All statuses"]', lists);
  ok(`${vp.name} no match: the words that were not understood are named, as text, with the way to clear them`,
    m.includes('There is no severity band "purple" and no rating status "<b>rate". No asset matches the filters in Fungible tokens') && /Clear filters/.test(m) && !(await page.$("#rs-results b")), m);
  m = await miss(`/research/?band=${"x".repeat(300)}`);
  ok(`${vp.name} no match: a very long word is cut, and nothing scrolls sideways`, m.includes(`"${"x".repeat(40)}…"`) && await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), m.length);
  m = await miss("/research/?band=severe&class=native");
  ok(`${vp.name} no match: a band the list has is never called unknown`, !/There is no/.test(m) && await page.inputValue("#rs-band") === "severe", m);
  await miss("/research/?q=zzzz&chain=eip155:1");
  await page.click('#rs-results a:has-text("Clear filters")');
  await settled(page);
  ok(`${vp.name} no match: Clear filters clears the chain too`, !new URL(page.url()).search && (await rowIds(page)).length === 25, page.url());
  await ctx.close();
}

// On a narrow screen the search field is always there and one button holds the rest.
async function folded(page, vp) {
  const seen = () => page.evaluate(() => ({ q: document.getElementById("rs-q").offsetParent !== null, band: document.getElementById("rs-band").offsetParent !== null, clear: document.getElementById("rs-clear").offsetParent !== null,
    label: document.getElementById("rs-fold").textContent, open: document.getElementById("rs-fold").getAttribute("aria-expanded"), focus: document.activeElement.id }));
  let s = await seen();
  ok(`${vp.name} fold: the search field shows, the lists to filter by do not, nothing to clear`, s.q && !s.band && !s.clear && s.label === "Filters" && s.open === "false", s);
  await page.focus("#rs-fold");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  s = await seen();
  ok(`${vp.name} fold: opens by keyboard, the next stop is the first list`, s.band && s.open === "true" && s.focus === "rs-cohort", s);
  await page.selectOption("#rs-band", "low");
  await settled(page);
  s = await seen();
  ok(`${vp.name} fold: says how many are on and offers to clear them; stays open`, s.label === "Filters (1 on)" && s.clear && s.open === "true", s);
  await page.reload();
  await settled(page);
  s = await seen();
  ok(`${vp.name} fold: closed again after a reload, still saying that one is on`, !s.band && s.label === "Filters (1 on)" && s.clear, s);
  await page.focus("#rs-clear");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.activeElement.id === "rs-fold", null, { timeout: 5000 }).catch(() => {});
  s = await seen();
  ok(`${vp.name} fold: clearing brings every row back and leaves focus on Filters`, s.label === "Filters" && !s.clear && s.focus === "rs-fold" && (await rowIds(page)).length === 25 && !/(class|chain|band|status|q)=/.test(new URL(page.url()).search), [s, page.url()]);
}

async function touch(browser, base, vp) {
  const { ctx, page } = await open(H.touchScreen(browser), base, vp, "/research/");
  await settled(page);
  const least = vp.width < 900 ? 44 : 24, name = await H.reach(page, "#rs-table tbody th > a");
  ok(`${vp.name}, touch screen: an asset's name, the row's only link to it, is a ${least}px target`, name.length === 25 && name.every((n) => n >= least), name);
  const covered = await page.$$eval("#rs-table tbody :is(input, summary)", (all) => all.filter((e) => e.checkVisibility()).filter((e) => {
    e.scrollIntoView({ block: "center", behavior: "instant" });
    const r = e.getBoundingClientRect();
    return [[r.left + r.width / 2, r.top + r.height / 2], [r.left + 3, r.top + 3], [r.right - 3, r.top + 3]].some(([x, y]) => { const hit = document.elementFromPoint(x, y); return !(hit && (hit === e || e.contains(hit))); });
  }).map((e) => e.textContent.trim() || e.id));
  ok(`${vp.name}, touch screen: and it covers none of the row's other controls`, covered.length === 0, covered);
  const views = await page.$eval(".vw-menu > summary", (e) => { const r = e.getBoundingClientRect(); return [r.width, r.height]; });
  ok(`${vp.name}, touch screen: the Views button is a 44px target`, views.every((n) => n >= 44), views);
  await ctx.close();
}

// Whatever is chosen in a list of the filters can be read in full, last digit included: a list
// is measured against a copy of itself that holds one option and takes the width it needs.
const cutOptions = (page) => page.$$eval("#rs-picks select", (lists) => lists.flatMap((list) => [...list.options].filter((o) => {
  const copy = list.cloneNode(false);
  copy.appendChild(o.cloneNode(true));
  copy.style.cssText = "position: absolute; visibility: hidden; width: auto; max-width: none;";
  list.parentNode.appendChild(copy);
  const needs = copy.getBoundingClientRect().width;
  copy.remove();
  return needs > list.getBoundingClientRect().width + 0.5;
}).map((o) => `${list.id}: ${o.text}`)));
async function readable(browser, base) {
  const holds = { fungible: "Demo chain 990002", nft: "NFT collection", rwa: "Real-world asset" };
  for (const width of [1440, 1200, 1024, 768, 390, 360, 320]) {
    const { ctx, page } = await open(browser, base, { width, height: 900 }, "/research/");
    for (const [cohort, name] of Object.entries(holds)) {
      await page.goto(`${base}/research/?cohort=${cohort}`);
      await settled(page);
      await unfold(page);
      const at = await page.evaluate(() => ({ wide: document.documentElement.scrollWidth, lines: new Set([...document.querySelectorAll("#rs-picks select")].map((l) => Math.round(l.getBoundingClientRect().top))).size,
        names: [...document.querySelectorAll("#rs-picks option")].map((o) => o.text) }));
      const cut = await cutOptions(page);
      ok(`${width}px ${cohort}: every choice of every filter fits its list${width < 1200 ? "" : ", and the lists fit one line"}`,
        cut.length === 0 && at.names.includes(name) && at.wide <= width && (width < 1200 || at.lines === 1), [cut, at]);
    }
    await ctx.close();
  }
}

// Nothing on screen moves when the list arrives, nor when the next one does (#537).
async function steady(browser, base, vp) {
  const { ctx, page } = await open(browser, base, vp, "/research/", { init: H.recordMoves });
  await settled(page);
  const arrive = await H.moves(page);
  await page.evaluate(() => document.querySelector('#rs-table th[data-key="severity"] .rs-sort').click());
  await page.waitForSelector('#rs-table th[data-key="severity"][aria-sort]', { timeout: 5000 });
  const sort = { moves: await H.moves(page), pager: await page.isVisible("#rs-pager a[data-page]") };
  ok(`${vp.name}: nothing moves when the list arrives`, arrive.length === 0, arrive);
  ok(`${vp.name}: nor when it is sorted: the pager leaves with the old list and is back with the new one`, sort.moves.length === 0 && sort.pager, sort);
  await ctx.close();
}

async function keyboardAndDeepLink(browser, base, vp) {
  const { ctx, page } = await open(browser, base, vp, "/research/");
  await settled(page);
  await unfold(page);
  // Reach the filters by keyboard and filter by class.
  await page.focus("#rs-class");
  await page.selectOption("#rs-class", "rwa");
  await settled(page);
  const cls = await page.evaluate(() => ({ options: [...document.querySelectorAll("#rs-class option")].map((o) => o.textContent), chosen: document.querySelector("#rs-class").selectedOptions[0].textContent,
    rows: [...document.querySelectorAll("#rs-table tbody tr")].map((tr) => [...tr.querySelectorAll(".rs-more dt")].filter((d) => d.textContent === "Classes").map((d) => d.nextElementSibling.textContent).concat(tr.querySelector('[data-label="Classes"]').textContent)) }));
  ok(`${vp.name}: classes read as words in the filter and in every row; the address keeps the code`, cls.chosen === "Real-world asset" && cls.options.length > 3 && cls.options.every((t) => /^[A-Z][A-Za-z -]+$/.test(t)) &&
    cls.rows.length > 0 && cls.rows.every((r) => r.length === 2 && r.every((t) => /^([A-Z][A-Za-z -]+)(, [A-Z][A-Za-z -]+)*$/.test(t) && t.includes("Real-world asset"))) && /class=rwa/.test(page.url()), cls);
  await page.focus("#rs-q");
  await page.keyboard.type("t");
  await page.keyboard.press("Enter");
  await settled(page);
  ok(`${vp.name}: filter by keyboard narrows the rows and announces the count`,
    await H.heard(page, "research-index", /of 30 assets/) && (await rowIds(page)).length < 30, await liveText(page));
  // Sort by severity from the header button.
  if (vp.width >= 760) {
    await page.focus('#rs-table th[data-key="severity"] .rs-sort');
    await page.keyboard.press("Enter");
    await settled(page);
    await page.waitForFunction(() => /Sorted by/.test((document.querySelector("[data-defi-live]") || {}).textContent || ""), null, { timeout: 5000 });
    const sortState = await page.$$eval("#rs-table thead th", (ths) => ths.map((t) => t.getAttribute("aria-sort")).filter(Boolean));
    ok(`${vp.name}: sort by keyboard sets aria-sort on that column only`,
      sortState.length === 1 && sortState[0] === "ascending" && (await page.getAttribute('#rs-table th[data-key="severity"]', "aria-sort")) === "ascending", sortState);
    ok(`${vp.name}: focus stays on the sort control after re-render`,
      await page.evaluate(() => document.activeElement.closest("th") && document.activeElement.closest("th").dataset.key === "severity"));
    ok(`${vp.name}: sort announced`, await H.heard(page, "research-index", /Sorted by Risk severity, ascending/), await liveText(page));
  }
  const url = page.url();
  const before = await rowIds(page);
  ok(`${vp.name}: URL carries filters and sort`, /class=rwa/.test(url) && /q=t/.test(url) && (vp.width < 760 || /sort=severity/.test(url)), url);
  await page.reload();
  await settled(page);
  ok(`${vp.name}: reloading the URL reproduces the same rows`, JSON.stringify(await rowIds(page)) === JSON.stringify(before));
  // Open a row from the keyboard.
  const link = page.locator("#rs-table tbody tr th a").first();
  const href = await link.getAttribute("href");
  await link.focus();
  await page.keyboard.press("Enter");
  await page.waitForURL((u) => u.pathname.startsWith("/research/asset/"), { timeout: 5000 }).catch(() => {});
  ok(`${vp.name}: Enter on an asset opens its detail route`, new URL(page.url()).pathname === "/research/asset/" && page.url().endsWith(href.replace(/^\//, "")), page.url());
  await ctx.close();

  // Deep link with as_of + page + sort.
  const d = await open(browser, base, vp, "/research/?as_of=2026-11-24&sort=-rank&page=2");
  await settled(d.page);
  const banner = await d.page.$eval("#rs-banners", (el) => el.innerText);
  ok(`${vp.name}: historical snapshot deep link shows its banner and date`, /Historical snapshot/.test(banner) && /2026-11-24/.test(banner), banner);
  ok(`${vp.name}: historical view does not call itself the latest`, !(await d.page.$eval("#rs-results", (el) => /most recent/i.test(el.innerText))));
  ok(`${vp.name}: deep link restores page 2 of the descending sort`, await H.heard(d.page, "research-index", /page 2 of 2/) && (await d.page.inputValue("#rs-asof")) === "2026-11-24");
  await d.ctx.close();
}

async function states(browser, base, vp) {
  // Slow: busy, count hidden.
  let release;
  const gate = new Promise((r) => { release = r; });
  let o = await open(browser, base, vp, "/research/", { route: { fixture: async (route) => { await gate; return route.continue(); } } });
  await o.page.waitForSelector('#rs-results[aria-busy="true"]', { state: "attached", timeout: 5000 });
  ok(`${vp.name} loading: results busy, one loading block, count hidden`, await o.page.$eval("#rs-count", (el) => !el.offsetParent) &&
    (await o.page.$$eval('#research-index [data-state="loading"]', (bs) => bs.map((b) => !!b.offsetParent))).join() === "true");
  release();
  await settled(o.page);
  ok(`${vp.name} loading → loaded: busy cleared, table present, loading block gone`, !!(await o.page.$("#rs-table")) && !(await o.page.$('#research-index [data-state="loading"]')));
  await o.ctx.close();

  // Failed snapshot: unavailable, last complete snapshot offered.
  o = await open(browser, base, vp, "/research/", { route: { fixture: (route) => route.request().url().includes("2026-12-01")
    ? route.fulfill({ status: 500, body: "boom" }) : route.continue() } });
  await settled(o.page);
  let txt = await o.page.$eval("#rs-results", (el) => el.innerText);
  ok(`${vp.name} unavailable: labelled, no ranks or dollar figures, last good snapshot offered`,
    !!(await o.page.$('#rs-results [data-state="unavailable"]')) && !/\$\d/.test(txt) && /2026-11-24/.test(txt) && !(await o.page.$("#rs-table")), txt);
  await o.page.click('#rs-results a:has-text("last complete snapshot")');
  await settled(o.page);
  ok(`${vp.name} unavailable → last good: historical snapshot loads with its date`, /as_of=2026-11-24/.test(o.page.url()) && !!(await o.page.$("#rs-table")));
  await o.ctx.close();

  // Empty snapshot.
  o = await open(browser, base, vp, "/research/", { route: { fixture: (route) => route.fulfill({ contentType: "application/json",
    body: JSON.stringify({ snapshot: { ...FIX.snapshot, coverage: { ...FIX.snapshot.coverage, entities_rated: 0, entities_total: 0 } }, rows: [] }) }) } });
  await settled(o.page);
  ok(`${vp.name} empty snapshot: empty state, no table`, !!(await o.page.$('#rs-results [data-state="empty"]')) && !(await o.page.$("#rs-table")));
  await o.ctx.close();

  // Zero matches.
  o = await open(browser, base, vp, "/research/?q=zzzz");
  await settled(o.page);
  ok(`${vp.name} zero matches: empty state with Clear filters`, /No matches/.test(await o.page.$eval("#rs-results", (el) => el.innerText)) &&
    !!(await o.page.$('#rs-results a:has-text("Clear filters")')));
  ok(`${vp.name} zero matches announced`, await H.heard(o.page, "research-index", /0 assets match/));
  await o.page.click('#rs-results a:has-text("Clear filters")');
  await settled(o.page);
  ok(`${vp.name} clear filters restores the rows`, (await rowIds(o.page)).length === 25 && !/q=/.test(o.page.url()));
  await o.ctx.close();

  // Live mode: the page shows the API's order, whatever it is, and a snapshot
  // the API calls stale gets the stale banner. The real handlers are driven in
  // test/research-live-a11y.cjs.
  const shuffled = [FIX.rows[3], FIX.rows[0], FIX.rows[29], FIX.rows[1], FIX.rows[2]];
  const apiCalls = [];
  const env = (data, status, coverage) => JSON.stringify({ data, status, links: { self: "/x", next: null }, meta: { as_of: "2026-12-01T00:00:00Z", known_at: "2026-12-01T00:00:00Z",
    generated_at: "2026-12-01T00:00:00Z", schema_version: "1.0.0-beta", policy_version: null, methodology_url: "/methodology/", license_notice: "", coverage: coverage || null } });
  const counts = { catalogued: 5, ranked: 5, withheld: 0, excluded: 0, pending: 0 };
  o = await open(browser, base, vp, "/research/", { live: true, route: { api: (u, route) => {
    apiCalls.push(u.pathname + u.search);
    const body = u.pathname === "/api/v1/rankings/fungible"
      ? env(shuffled.map((r) => ({ subject: { subject_type: "asset", subject_id: r.asset_id }, rank: r.rank, rank_status: r.rank == null ? "withheld" : "ranked", reason: r.rank == null ? "no-price" : null,
          circulating_market_cap: { value: r.cap_usd, unit: "USD", reason: null }, inputs: { price_observed_at: r.cap_as_of, supply_observed_at: r.cap_as_of } })), "stale",
        { ...counts, snapshot: { snapshot_id: "snap-live-test", cohort: "fungible", snapshot_at: "2026-12-01T00:00:00Z", published_at: "2026-12-01T00:00:00Z", universe: counts } })
      : u.pathname === "/api/v1/assets" ? env(shuffled.map((r) => ({ id: r.asset_id, ticker: r.symbol, display_name: r.name, class: r.classes[0] })), "populated")
      : env([], "populated");
    return route.fulfill({ contentType: "application/json", body });
  } } });
  await settled(o.page);
  ok(`${vp.name} live: renders rows in the API's order, not re-ranked`, JSON.stringify(await rowIds(o.page)) === JSON.stringify(shuffled.map((r) => r.asset_id)), await rowIds(o.page));
  ok(`${vp.name} live: asks the served route, with no parameter it does not accept`, apiCalls.some((c) => c.startsWith("/api/v1/rankings/fungible?")) && !apiCalls.some((c) => /[?&](sort|page|band|status|class|q)=/.test(c)), apiCalls);
  ok(`${vp.name} live: a snapshot the API calls stale shows the stale banner and no demo label`,
    !!(await o.page.$('#rs-banners [data-state="stale"]')) && !(await o.page.$('#rs-banners [data-state="demo"]')));
  await o.ctx.close();

  o = await open(browser, base, vp, "/research/", { live: true, route: { api: (u, route) => route.fulfill({ status: 503, body: "{}" }) } });
  await settled(o.page);
  ok(`${vp.name} live API down: unavailable, nothing invented, and no empty lists to filter by`, !!(await o.page.$('#rs-results [data-state="unavailable"]')) && !(await o.page.$("#rs-table")) && !(await o.page.isVisible("#rs-filters")));
  await o.ctx.close();

  // N39: an outage offers "Try again", and it recovers once the source answers.
  let down = true;
  o = await open(browser, base, vp, "/research/", { route: { fixture: (route) => down ? route.abort("failed") : route.continue() } });
  await settled(o.page);
  const retry = o.page.locator('#rs-results a:has-text("Try again")');
  ok(`${vp.name} network failure: unavailable with a Try again link`, !!(await o.page.$('#rs-results [data-state="unavailable"]')) && (await retry.count()) === 1);
  down = false;
  await retry.focus(); await o.page.keyboard.press("Enter");
  await o.page.waitForSelector("#rs-table", { timeout: 10000 }).catch(() => {});
  ok(`${vp.name} network failure → Try again: the table loads`, (await rowIds(o.page)).length === 25);
  await o.ctx.close();

  // NFT cohort switch.
  o = await open(browser, base, vp, "/research/");
  await settled(o.page);
  await unfold(o.page);
  await o.page.selectOption("#rs-cohort", "nft");
  await o.page.waitForFunction(() => /NFT collections/.test((document.querySelector("#rs-table caption") || {}).textContent || ""), null, { timeout: 5000 });
  ok(`${vp.name} cohort switch: NFT cohort with its own universe`, /· 4 assets ranked · 3 of 4 rated,/.test(await o.page.innerText("#rs-strip")) && /1 of 4 assets has no overall rating/.test(await o.page.innerText("#rs-banners")) && /cohort=nft/.test(o.page.url()));
  const f = await fits(o.page, vp);
  ok(`${vp.name} NFT cohort: no horizontal page scroll`, f.ok, f.w);
  // The sample has no page, record or comparison for a collection: its row says so and links nowhere.
  const rows = await o.page.$$eval("#rs-table tbody tr", (r) => r.map((e) => ({ links: [...e.querySelectorAll('a[href*="/research/"], input, button[data-watch]')].map((a) => a.outerHTML.slice(0, 80)), said: /Collections have no page of their own yet/.test(e.textContent) })));
  ok(`${vp.name} NFT cohort: no row offers a page, record, comparison or watch that does not exist`, rows.length === 4 && rows.every((r) => !r.links.length && r.said), rows);

  // Real-world assets have their own list and their own measure (#171). Neither
  // this list nor the NFT one calls its values a capitalization.
  const named = async (label) => o.page.evaluate((l) => {
    const cells = [...document.querySelectorAll("#rs-table tbody tr")].map((tr) => tr.querySelector(`[data-label="${l}"]`));
    return { all: cells.length > 0 && cells.every((c) => c && /not market cap/.test(c.innerText)), n: cells.length, cap: !!document.querySelector('#rs-table [data-label="Circulating cap"]'),
      text: document.querySelector("#rs-table caption").textContent + " " + document.querySelector("#rs-strip").textContent };
  }, label);
  let m = await named("Indicative value");
  ok(`${vp.name} NFT cohort: every value is labelled indicative, none a capitalization`, m.all && m.n === 4 && !m.cap && !/capitali[sz]ation|circulating cap/i.test(m.text), m);
  await o.page.selectOption("#rs-cohort", "rwa");
  await o.page.waitForFunction(() => /Real-world assets/.test((document.querySelector("#rs-table caption") || {}).textContent || ""), null, { timeout: 5000 });
  m = await named("Value at issuer NAV");
  ok(`${vp.name} real-world assets: own list, every value labelled as value at issuer NAV, none a capitalization`, m.all && m.n === 3 && !m.cap && !/capitali[sz]ation|circulating cap/i.test(m.text), m);
  const fr = await fits(o.page, vp);
  ok(`${vp.name} real-world assets: no horizontal page scroll`, fr.ok, fr.w);
  await o.ctx.close();
}

// Compare tray (#219): pick by keyboard, keep the selection across pages
// and reload, cap at four, remove from the tray, hand off in pick order.
async function compareTray(browser, base, vp) {
  const sym = (x) => FIX.rows.find((r) => r.symbol === x && !/Bridged/.test(r.name)).asset_id;
  const [HLC, AUR, BSL, KUSD, MIN] = ["HLC", "AUR", "BSL", "KUSD", "MIN"].map(sym);
  const { ctx, page, errors } = await open(browser, base, vp, "/research/");
  await settled(page);
  ok(`${vp.name} tray: hidden until something is picked`, await page.$eval("#rs-tray", (t) => t.hidden));
  const box = (id) => `input[data-compare="${id}"]`;
  ok(`${vp.name} tray: each row's checkbox is named for its asset`, /Compare\s+Halcyon/.test(await page.$eval(box(HLC), (b) => b.closest("label").textContent)));
  await page.focus(box(HLC));
  await page.keyboard.press("Space");
  await page.waitForSelector("#rs-tray:not([hidden])");
  ok(`${vp.name} tray: one picked asks for another, no compare link yet`, /Select at least one more/.test(await page.textContent("#rs-tray")) && !(await page.$("#rs-tray a")) &&
    (await page.evaluate(() => document.activeElement.dataset.compare)) === HLC);
  await page.focus(box(AUR));
  await page.keyboard.press("Space");
  await page.waitForSelector("#rs-tray a.rs-tray-go");
  ok(`${vp.name} tray: compare link keeps pick order, not rank order`, (await page.getAttribute("#rs-tray a.rs-tray-go", "href")) === `/research/compare/?ids=${HLC}%2C${AUR}`);
  // The general link rule of landing.css must not beat the button's own colours.
  const colours = await page.$eval("#rs-tray a.rs-tray-go", (a) => { const s = getComputedStyle(a); return [s.color, s.backgroundColor]; });
  const light = (c) => c.match(/\d+(\.\d+)?/g).slice(0, 3).map((v) => v / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((t, v, i) => t + v * [0.2126, 0.7152, 0.0722][i], 0.05);
  const [text, back] = colours.map(light);
  ok(`${vp.name} tray: the words on the compare button can be read`, Math.max(text, back) / Math.min(text, back) >= 4.5, colours);
  // announce() clears the live region and sets the message on the next frame;
  // the tray link above is already in the DOM by then, so wait for the message.
  await page.waitForFunction(() => /2 of 4 selected/.test((document.querySelector("#research-index [data-defi-live]") || {}).textContent || ""), null, { timeout: 5000 }).catch(() => {});
  ok(`${vp.name} tray: selection in the URL, announced`, new URL(page.url()).searchParams.get("compare") === `${HLC},${AUR}` && await H.heard(page, "research-index", /2 of 4 selected/), await liveText(page));
  // Page 2 and back: the selection survives; MIN (page 2) can be picked too.
  await page.click('#rs-pager a[data-page="2"]');
  await page.waitForFunction(() => /page 2 of/.test(document.getElementById("rs-count").textContent));
  ok(`${vp.name} tray: selection kept on page 2`, (await page.$$eval("#rs-tray li", (l) => l.length)) === 2);
  await page.focus(box(MIN));
  await page.keyboard.press("Space");
  await page.waitForFunction(() => document.querySelectorAll("#rs-tray li").length === 3);
  await page.goBack();
  await settled(page);
  await page.reload();
  await settled(page);
  ok(`${vp.name} tray: reload restores picks (checked boxes and tray)`, (await page.$eval(box(HLC), (b) => b.checked)) && (await page.$eval(box(AUR), (b) => b.checked)) &&
    (await page.$$eval("#rs-tray li", (l) => l.length)) >= 2);
  // Fill to four from the current URL state, then everything else is disabled.
  const cur = new URL(page.url()).searchParams.get("compare").split(",");
  for (const id of [BSL, KUSD]) if (cur.length < 4 && !cur.includes(id)) { await page.check(box(id)); cur.push(id); }
  await page.waitForFunction(() => document.querySelectorAll("#rs-tray li").length === 4);
  ok(`${vp.name} tray: at four, unpicked boxes disabled and the tray says why`,
    (await page.$$eval("input[data-compare]:not(:checked)", (bs) => bs.every((b) => b.disabled))) && /At most 4 assets/.test(await page.textContent("#rs-tray-note")));
  await page.focus(`#rs-tray [data-unpick="${AUR}"]`);
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelectorAll("#rs-tray li").length === 3);
  ok(`${vp.name} tray: remove from the tray unchecks the row and focuses it`, !(await page.$eval(box(AUR), (b) => b.checked)) &&
    (await page.evaluate(() => document.activeElement.dataset.compare)) === AUR && !(await page.$eval(box(AUR), (b) => b.disabled)));
  ok(`${vp.name} tray: no horizontal page scroll`, (await fits(page, vp)).ok);
  // N35: open an asset from the list, then Back: the same picks, in the same order, boxes checked.
  const before = await page.$$eval("#rs-tray li [data-unpick]", (b) => b.map((x) => x.dataset.unpick));
  await Promise.all([page.waitForURL(/\/research\/asset\//), page.click("#rs-table tbody tr:first-child a[href*='/research/asset/']")]);
  await page.goBack();
  await settled(page);
  await page.waitForFunction((n) => document.querySelectorAll("#rs-tray li").length === n, before.length);
  const after = await page.$$eval("#rs-tray li [data-unpick]", (b) => b.map((x) => x.dataset.unpick));
  ok(`${vp.name} tray: Back from an asset restores the picks in order, boxes checked`, after.join() === before.join() &&
    (await page.$$eval("input[data-compare]:checked", (bs) => bs.map((b) => b.dataset.compare))).every((id) => before.includes(id)), { before, after });
  const href = await page.getAttribute("#rs-tray a.rs-tray-go", "href");
  await page.click("#rs-tray a.rs-tray-go");
  await page.waitForSelector("#rc-table", { timeout: 10000 });
  const cols = await page.$$eval("#rc-table thead th[data-subject]", (t) => t.map((x) => x.dataset.subject));
  ok(`${vp.name} tray: hands off to the comparison in the same order`, cols.join(",") === decodeURIComponent(href.split("ids=")[1]), { cols, href });
  // N35: from the comparison to an asset and Back: the comparison keeps its assets.
  const cmpUrl = page.url();
  await Promise.all([page.waitForURL(/\/research\/asset\//), page.click("#rc-table a[href*='/research/asset/']")]);
  await page.goBack();
  await page.waitForSelector("#rc-table", { timeout: 10000 });
  ok(`${vp.name} compare: Back from an asset keeps the same assets in the same order`, page.url() === cmpUrl &&
    (await page.$$eval("#rc-table thead th[data-subject]", (t) => t.map((x) => x.dataset.subject))).join(",") === cols.join(","));
  ok(`${vp.name} tray: no page errors`, errors.length === 0, errors);
  await ctx.close();
}

// Subject search contract (#536): keyboard only, the count is announced, a
// match is never opened for the reader, and every result names its type and
// identifier.
async function subjectSearch(browser, base, vp) {
  const { ctx, page, errors } = await open(browser, base, vp, "/research/");
  await settled(page);
  const total = await page.$$eval("#rs-table tbody tr", (r) => r.length);
  await page.focus("#rs-q");
  await page.keyboard.type("usd");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => /q=usd/.test(location.search), null, { timeout: 10000 });
  await settled(page);
  await page.waitForTimeout(300);
  const r = await page.evaluate(() => ({
    path: location.pathname, rows: [...document.querySelectorAll("#rs-table tbody tr")].map((tr) => tr.innerText),
    focus: document.activeElement && document.activeElement.id,
  }));
  const said = await liveText(page);
  ok(`${vp.name} search: several matches stay a list; nothing is opened for the reader`,
    r.path === "/research/" && r.rows.length > 1 && r.rows.length < total && r.focus === "rs-q", { path: r.path, n: r.rows.length, total, focus: r.focus });
  ok(`${vp.name} search: the result count is announced`, new RegExp("^" + r.rows.length + " of \\d+ assets match").test(said.trim()), said);
  ok(`${vp.name} search: every result shows its subject type and identifier`,
    r.rows.every((t) => /\bAsset\b/.test(t) && /ast_[0-9a-z]{4}/.test(t)), r.rows.map((t) => t.slice(0, 80)));
  ok(`${vp.name} search: no page errors`, errors.length === 0, errors);
  await ctx.close();
}

async function zoom(browser, base) {
  // 200% zoom on a 1280px window lays out as 640 CSS px.
  const vp = { name: "200% zoom", width: 640, height: 450 };
  const { ctx, page } = await open(browser, base, vp, "/research/");
  await settled(page);
  const f = await fits(page, vp);
  ok(`200% zoom: no horizontal page scroll`, f.ok, f.w);
  ok(`200% zoom: reasons wrap, not truncated`, await page.$eval("#rs-table", (t) => [...t.querySelectorAll(".rs-reason")].every((r) => r.scrollWidth <= r.clientWidth + 1)));
  await ctx.close();
}

// N13: as_of is an observation date. Between snapshots the one in force is
// shown and named; before any snapshot, or not a date, is "nothing here", never an outage.
async function asOfMismatch(browser, base, vp) {
  let { ctx, page, errors } = await open(browser, base, vp, "/research/?as_of=2026-11-30");
  await settled(page);
  const ban = await page.$eval('[data-banner="historical"]', (b) => b.innerText).catch(() => "");
  ok(`${vp.name} as_of between snapshots: shows the one in force and says so`, /2026-11-24/.test(ban) && /in force on 2026-11-30/.test(ban) &&
    (await page.inputValue("#rs-asof")) === "2026-11-24" && (await rowIds(page)).length === 25, ban);
  await ctx.close();
  for (const bad of ["2020-01-01", "garbage"]) {
    ({ ctx, page, errors } = await open(browser, base, vp, "/research/?as_of=" + bad));
    await settled(page);
    const t = await page.$eval("#rs-results", (r) => r.innerText);
    ok(`${vp.name} as_of=${bad}: empty state with a way back, not "did not answer"`, !!(await page.$('#rs-results [data-state="empty"]')) &&
      !/did not answer|unavailable/i.test(t) && !!(await page.$('#rs-results a[href="/research/"]')), t.slice(0, 200));
    await unfold(page);
    const days = await page.$$eval("#rs-asof option", (o) => o.map((e) => (e.selected ? "*" : "") + e.text)), cohorts = await page.$$eval("#rs-cohort option", (o) => o.map((e) => e.text));
    ok(`${vp.name} as_of=${bad}: the filters show the date asked for and offer the published ones`, days.join("|") === `*${bad}|2026-12-01 (most recent)|2026-11-24` && cohorts.length > 1 && cohorts.join() === COHORTS.join(), { days, cohorts });
    await page.selectOption("#rs-asof", "2026-11-24");
    await settled(page);
    ok(`${vp.name} as_of=${bad}: picking one of them opens it`, (await rowIds(page)).length === 25 && /[?&]as_of=2026-11-24(&|$)/.test(page.url()) &&
      (await page.$$eval("#rs-asof option", (o) => o.map((e) => (e.selected ? "*" : "") + e.text))).join("|") === "2026-12-01 (most recent)|*2026-11-24", page.url());
    ok(`${vp.name} as_of=${bad}: no page errors`, errors.length === 0, errors);
    await ctx.close();
  }
  ({ ctx, page, errors } = await open(browser, base, vp, "/research/?cohort=nosuch"));
  await settled(page);
  ok(`${vp.name} a cohort that does not exist: says so, and the way out is a list that does`, /No cohort named 'nosuch'/.test(await page.innerText("#rs-results")) &&
    (await page.$$eval("#rs-results a", (a) => a.map((x) => x.textContent + " " + x.getAttribute("href")))).join() === "Open the fungible tokens list /research/", await page.innerText("#rs-results"));
  ok(`${vp.name} a cohort that does not exist: no page errors`, errors.length === 0, errors);
  await ctx.close();
}

// N12: one historical snapshot carried list -> detail -> compare -> rating by
// following the page's own links, never by editing the URL.
async function snapshotJourney(browser, base, vp) {
  const { ctx, page, errors } = await open(browser, base, vp, "/research/?as_of=2026-11-24");
  await settled(page);
  await Promise.all([page.waitForURL(/\/research\/asset\//), page.click("#rs-table tbody tr:first-child a[href*='/research/asset/']")]);
  ok(`${vp.name} journey: index row opens the asset at the same snapshot`, /as_of=2026-11-24/.test(page.url()), page.url());
  await page.waitForSelector(".ra-rating");
  ok(`${vp.name} journey: asset shows that snapshot's model`, /asset-2026\.11-demo/.test(await page.$eval(".ra-rating", (e) => e.innerText)));
  const rating = await page.getAttribute('[data-section="peers"] a[href*="/research/rating/"], .ra-cite a[href*="/research/rating/"]', "href");
  await Promise.all([page.waitForURL(/\/research\/compare\//), page.click('[data-section="peers"] a[href*="/research/compare/"]')]);
  await page.waitForSelector("#rc-table");
  ok(`${vp.name} journey: compare keeps the snapshot, historical banner and model`, /as_of=2026-11-24/.test(page.url()) &&
    !!(await page.$('[data-banner="historical"]')) && /asset-2026\.11-demo/.test(await page.$eval("#rc-table", (t) => t.innerText)));
  ok(`${vp.name} journey: the asset's rating link is pinned to that snapshot`, /snapshot=ds-demo-2026-11-24/.test(rating || ""), rating);
  await page.goto(base + rating);
  await page.waitForFunction(() => { const b = document.getElementById("rr-body"); return b && !b.hasAttribute("aria-busy") && b.innerText.trim(); });
  ok(`${vp.name} journey: rating record says it is superseded, not current`, /superseded/i.test(await page.$eval("#research-rating", (v) => v.innerText)));
  ok(`${vp.name} journey: no page errors`, errors.length === 0, errors);
  await ctx.close();
}

// #222 scope 3: cohort export of one ranking snapshot. Keyboard-reachable named
// controls; the file holds every row the index shows (all pages), each with the
// snapshot id; completion and failure are announced.
async function cohortExport(browser, base, vp) {
  const { ctx, page, errors } = await open(browser, base, vp, "/research/");
  await settled(page);
  const names = await page.$$eval("#rs-export [data-cohort-export]", (bs) => bs.map((b) => b.textContent.replace(/\s+/g, " ").trim()));
  ok(`${vp.name} cohort export: two named controls once the table is shown`, !(await page.$eval("#rs-export", (e) => e.hidden)) &&
    names.join("|") === "Download CSV of this ranking snapshot|Download JSON of this ranking snapshot", names);
  // The export code is fetched on the first export, not with the page. If that
  // fails the reader is told, nothing is downloaded, and the next press works.
  ok(`${vp.name} cohort export: a page view does not load the export code`, !(await page.evaluate(() => !!window.DefiResearchExport)));
  await ctx.route("**/research-export.js", (r) => r.abort());
  let early = false;
  const onEarly = () => { early = true; };
  page.on("download", onEarly);
  await page.click("#rs-export [data-cohort-export='csv']");
  await page.waitForFunction(() => /part of this page did not load/.test((document.querySelector("#research-index [data-defi-live]") || {}).textContent || ""), null, { timeout: 3000 }).catch(() => {});
  ok(`${vp.name} cohort export: export code blocked, announced and nothing downloaded`, /Export failed: part of this page did not load\./.test(await liveText(page)) && !early, await liveText(page));
  const shownFailure = () => page.$$eval('#rs-export [data-state="error"]', (es) => es.map((e) => (e.offsetParent !== null ? "" : "hidden: ") + e.innerText.replace(/\s+/g, " ")));
  let fail = await shownFailure();
  ok(`${vp.name} cohort export: the failure is shown beside the buttons, with what to do`, fail.length === 1 && /^\S+ Something went wrong · Export Part of this page did not load\. Nothing was downloaded\. Press the button to try again\.$/.test(fail[0]), fail);
  page.off("download", onEarly);
  await ctx.unroute("**/research-export.js");
  // A file that takes a while: the button says so, and a second press starts nothing more.
  await ctx.route("**/research-export.js", async (r) => { await new Promise((done) => setTimeout(done, 900)); return r.continue(); });
  await page.focus("#rs-export [data-cohort-export='csv']");
  const label = () => page.$eval("#rs-export [data-cohort-export='csv']", (b) => b.textContent);
  let files = 0;
  page.on("download", () => { files++; });
  const coming = page.waitForEvent("download", { timeout: 5000 });
  await page.keyboard.press("Enter");
  const preparing = await page.waitForFunction(() => /^Preparing…/.test(document.querySelector("#rs-export [data-cohort-export='csv']").textContent), null, { timeout: 3000 }).then(() => true, () => false);
  await page.keyboard.press("Enter");
  const dl = await coming;
  await page.waitForFunction(() => /^Download CSV/.test(document.querySelector("#rs-export [data-cohort-export='csv']").textContent), null, { timeout: 3000 }).catch(() => {});
  ok(`${vp.name} cohort export: a slow file shows Preparing… on its button, then the name again, and is saved once`, preparing && await label() === "Download CSV of this ranking snapshot" && files === 1, [preparing, await label(), files]);
  await ctx.unroute("**/research-export.js");
  const text = fs.readFileSync(await dl.path(), "utf8");
  const lines = text.trim().split("\r\n");
  ok(`${vp.name} cohort export CSV: named by cohort and snapshot, every row of the snapshot (both pages), each with the snapshot id`,
    dl.suggestedFilename() === "ranking_fungible_ds-demo-2026-12-01.csv" && lines.length === FIX.rows.length + 1 &&
    lines.slice(1).every((l) => l.startsWith('"ds-demo-2026-12-01","fungible","2026-12-01T00:00:00Z"')), [dl.suggestedFilename(), lines.length]);
  await page.waitForFunction(() => /Exported 30 rows of snapshot 2026-12-01 as CSV/.test((document.querySelector("#research-index [data-defi-live]") || {}).textContent || ""), null, { timeout: 3000 }).catch(() => {});
  ok(`${vp.name} cohort export: the shown failure is gone after a download that worked`, (await shownFailure()).length === 0, await shownFailure());
  ok(`${vp.name} cohort export: completion announced`, await H.heard(page, "research-index", /Exported 30 rows of snapshot 2026-12-01 as CSV\./), await liveText(page));
  const [dj] = await Promise.all([page.waitForEvent("download", { timeout: 5000 }), page.click("#rs-export [data-cohort-export='json']")]);
  const j = JSON.parse(fs.readFileSync(await dj.path(), "utf8"));
  const shown = await rowIds(page);
  ok(`${vp.name} cohort export JSON: the rows the index shows, in its order, snapshot named`, j.snapshot.snapshot_id === "ds-demo-2026-12-01" &&
    JSON.stringify(j.rows.slice(0, shown.length).map((r) => r.asset_id)) === JSON.stringify(shown));
  ok(`${vp.name} cohort export: no horizontal page scroll`, (await fits(page, vp)).ok);
  // Failure: page 2 cannot be loaded → announced, nothing downloaded.
  await ctx.route("**/assets/fixtures/research/rankings-*", (r) => r.abort());
  let downloaded = false;
  page.once("download", () => { downloaded = true; });
  await page.click("#rs-export [data-cohort-export='csv']");
  await page.waitForFunction(() => /Export failed/.test((document.querySelector("#research-index [data-defi-live]") || {}).textContent || ""), null, { timeout: 3000 }).catch(() => {});
  ok(`${vp.name} cohort export: failure announced, nothing downloaded`, await H.heard(page, "research-index", /Export failed/) && !downloaded, await liveText(page));
  fail = await shownFailure();
  ok(`${vp.name} cohort export: a list that cannot be read is said beside the buttons, without the browser's own error text`, fail.length === 1 && /The snapshot could not be loaded\. Nothing was downloaded\./.test(fail[0]) && !/fetch|HTTP/i.test(fail[0] + await liveText(page)), fail);
  await ctx.unroute("**/assets/fixtures/research/rankings-*");
  await unfold(page);
  await page.selectOption("#rs-band", "low");
  await settled(page);
  ok(`${vp.name} cohort export: a failure is not carried over to another list`, (await shownFailure()).length === 0, await shownFailure());
  ok(`${vp.name} cohort export: no page errors`, errors.length === 0, errors);
  await ctx.close();
}

// Two quick choices, the first answered last; then a cohort that gets no answer.
async function lateList(browser, base, vp) {
  let o = await open(browser, base, vp, "/research/", { route: { fixture: async (route) => { if (/rankings-nft/.test(route.request().url())) await new Promise((r) => setTimeout(r, 700)); return route.continue(); } } });
  await settled(o.page);
  await unfold(o.page);
  await o.page.selectOption("#rs-cohort", "nft");
  await o.page.selectOption("#rs-cohort", "rwa");
  await o.page.waitForTimeout(1200);
  const now = await o.page.evaluate(() => [location.search, document.getElementById("rs-cohort").value, document.querySelector("#rs-table caption").textContent]);
  ok(`${vp.name} two quick choices: the late answer to the first does not replace the second`, /cohort=rwa/.test(now[0]) && now[1] === "rwa" && !/NFT/.test(now[2]), now);
  await o.ctx.close();
  o = await open(browser, base, vp, "/research/", { route: { fixture: (route) => (/rankings-nft/.test(route.request().url()) ? route.abort("failed") : route.continue()) } });
  await settled(o.page);
  await unfold(o.page);
  const dates = () => o.page.$$eval("#rs-asof option", (l) => l.map((x) => x.value || x.textContent));
  const before = await dates();
  await o.page.selectOption("#rs-cohort", "nft");
  await o.page.waitForSelector('#rs-results [data-state="unavailable"]');
  ok(`${vp.name} a cohort that gets no answer: the dates of the one before are not offered for it`, before.length > 1 && (await dates()).join() !== before.join(), [before, await dates()]);
  await o.ctx.close();
}

(async () => {
  H.requireBuilt("research/index.html");
  const server = await H.serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  try {
    for (const vp of VPS) {
      console.log(`\n${vp.name}`);
      await loaded(browser, base, vp);
      await subjectSearch(browser, base, vp);
      await chainFilter(browser, base, vp);
      await filters(browser, base, vp);
      await lateList(browser, base, vp);
      await keyboardAndDeepLink(browser, base, vp);
      await touch(browser, base, vp);
      await steady(browser, base, vp);
      await states(browser, base, vp);
      await compareTray(browser, base, vp);
      await snapshotJourney(browser, base, vp);
      await asOfMismatch(browser, base, vp);
      await cohortExport(browser, base, vp);
    }
    console.log("\nfilter lists, wide to narrow");
    await readable(browser, base);
    console.log("\n200% zoom");
    await zoom(browser, base);
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${T.passed}/${T.passed + T.failed} passed`);
  process.exit(T.failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
