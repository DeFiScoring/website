#!/usr/bin/env node
// The research pages in live mode (#217, #218, #220, #139) in a real Chromium,
// signed out, against the real /api/v1 handlers over a synthetic database
// (test/lib/research-live-world.mjs): 320, 390, 768 and 1280px, and 200% zoom.
//
// Journey by keyboard: index → asset → rating record. Then each state a live
// source can be in: denied, empty, stale, interrupted and recovered, withheld
// under licence. Emulated browser evidence only: no device, no screen reader.
//
// Not part of `npm test` (needs a built site and a browser):
//   npm run build && node test/research-live-a11y.cjs
"use strict";

const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");

const T = H.counter();
const ok = T.check;
const VPS = [{ name: "320px", width: 320, height: 640 }, { name: "390px", width: 390, height: 844 }, { name: "768px", width: 768, height: 1024 },
  { name: "1280px", width: 1280, height: 900 }, { name: "200% zoom", width: 640, height: 400 }];
let world, answer, past, reissued, gone, off, lagging;

// over(url) may return { status, body } or "abort"; anything else is the real handler.
async function open(browser, base, vp, url, { over = () => null, cleared = true } = {}) {
  const api = async (u, route) => {
    const o = await over(u);
    if (o === "abort") return route.abort("connectionreset");
    if (o) return route.fulfill({ status: o.status, contentType: "application/json", body: o.body || "{}" });
    const r = await answer(world, u.pathname + u.search, { cleared });
    return route.fulfill({ status: r.status, headers: Object.fromEntries(r.headers), body: await r.text() });
  };
  const o = await H.newPage(browser, base, { width: vp.width, height: vp.height, api });
  await o.ctx.addInitScript(() => { window.DEFI_RESEARCH_LIVE = true; });
  o.fixtures = [];
  o.page.on("request", (r) => { if (r.url().includes("/assets/fixtures/")) o.fixtures.push(r.url()); });
  await o.page.goto(base + url);
  await settled(o.page);
  return o;
}
const settled = (page) => page.waitForFunction(() => {
  const r = document.querySelector("#rs-results, #ra-body, #rr-body, #rc-body, #rl-body");
  return r && !r.hasAttribute("aria-busy") && r.innerHTML.trim() !== "" && !document.querySelector('[data-state="loading"]');
}, null, { timeout: 15000 });
const text = (page) => page.innerText("[data-defi-view]");

async function sound(o, vp, what) {
  const wide = await o.page.evaluate(() => {
    const w = document.documentElement.clientWidth;
    return document.documentElement.scrollWidth <= w ? null : [...document.querySelectorAll("main *")].filter((e) => e.getBoundingClientRect().right > w + 1 && !e.closest(".dt-scroll")).slice(0, 3).map((e) => e.outerHTML.slice(0, 90));
  });
  ok(`${vp.name} ${what}: no sideways page scroll`, !wide, wide);
  ok(`${vp.name} ${what}: no script error, no demo fixture read, no demo label`, !o.errors.length && !o.fixtures.length && !(await o.page.$('[data-state="demo"]')), { e: o.errors, f: o.fixtures });
  const t = await text(o.page);
  ok(`${vp.name} ${what}: no undefined, null, NaN, "[object" or raw status code on the page`, !/\bundefined\b|\bNaN\b|\[object|\bnull\b|HTTP \d/.test(t), t.match(/.{30}(undefined|NaN|\[object|\bnull\b|HTTP \d).{0,10}/));
}

async function journey(browser, base, vp) {
  const o = await open(browser, base, vp, "/research/"), page = o.page;
  await sound(o, vp, "index");
  const t = await text(page);
  const row = await page.$eval(`#rs-table tr[data-asset="${world.rated}"]`, (e) => e.innerText);
  ok(`${vp.name} index: a rated row shows its figure, band and date; an unrated one says "Not scored"`, /\d+\/100/.test(row) && /(Low|Moderate|Elevated|High|Severe) risk/.test(row) && row.includes(world.riskDay) && /Not scored/.test(t) && !/(^|\s)0%/.test(t), row);
  // The class of this asset was recorded after the ranking was published.
  const cls = await page.$eval(`#rs-table tr[data-asset="${world.rated}"]`, (tr) => [tr.querySelector('[data-label="Classes"]').textContent, [...tr.querySelectorAll(".rs-more dt")].find((d) => d.textContent === "Classes").nextElementSibling.textContent]);
  ok(`${vp.name} index: an asset without a recorded class says so, not an empty cell`, cls.every((c) => c === "Not recorded"), cls);
  ok(`${vp.name} index: the severity header says what the figure means`, (await page.locator('#rs-table th[data-key="severity"]').getByRole("button", { name: "Risk severity (0–100, higher = more risk)", exact: true }).count()) === 1);
  ok(`${vp.name} index: the summary names the model behind the ratings`, /protocol-token-risk@/.test(await page.innerText("#rs-strip")) && !/not part of this list/.test(t));
  ok(`${vp.name} index: severity can be filtered and sorted`, !(await page.isDisabled("#rs-band")) && !(await page.isDisabled("#rs-status")) && !!(await page.$('#rs-table th[data-key="severity"] button')));
  const overlap = await page.evaluate(() => [...document.querySelectorAll("#rs-table tbody tr")].filter((tr) => {
    const b = tr.querySelector('[data-label="Rank"] .defi-state-badge'), a = tr.querySelector("th a");
    if (!b || !a) return false;
    const x = b.getBoundingClientRect(), y = a.getBoundingClientRect();
    return x.right > y.left && x.left < y.right && x.bottom > y.top && x.top < y.bottom;
  }).length);
  ok(`${vp.name} index: the Unranked badge does not cover the asset name`, overlap === 0, overlap);

  // Keyboard: Tab to the first asset's link and follow it.
  let on = null;
  for (let i = 0; i < 60 && on !== world.rated; i++) {
    await page.keyboard.press("Tab");
    on = await page.evaluate(() => { const a = document.activeElement, tr = a.closest && a.closest("#rs-table tbody tr"); return tr && a.matches("th a") ? tr.dataset.asset : null; });
  }
  ok(`${vp.name} keyboard: Tab reaches the first asset's link`, on === world.rated, on);
  await page.keyboard.press("Enter");
  await page.waitForURL(/\/research\/asset\//);
  await settled(page);
  ok(`${vp.name} keyboard: Enter opens that asset as it is now, not at the date of the ranking`, page.url().includes(world.rated) && !/as_of=/.test(page.url()) && Boolean(await page.$(".ra-big")), page.url());
  await page.goto(base + "/research/asset/?id=" + world.rated + "&as_of=2026-11-02");
  await settled(page);
  ok(`${vp.name} asset on a date before any rating: says none was published, keeps the rank`, /No rating of this asset was published on or before 2026-11-02/.test(await text(page)) && /#1/.test(await text(page)));
  await sound(o, vp, "asset, past date");
  // The answer names the rating published later, so the page leads to it.
  const later = page.locator('.ra-rating a');
  ok(`${vp.name} asset on a date before any rating: the most recent one is offered with its date`, (await later.count()) === 1 && (await later.textContent()) === "Open the most recent rating, dated " + world.riskDay, await later.allTextContents());
  await later.focus(); await page.keyboard.press("Enter");
  await page.waitForSelector(".ra-big", { timeout: 10000 }).catch(() => {});
  ok(`${vp.name} asset on a date before any rating: the link opens that rating`, page.url().includes("snapshot=" + world.riskSnapshot) && !!(await page.$(".ra-big")), page.url());
  await page.goto(base + "/research/asset/?id=" + world.unrated);
  await settled(page);
  ok(`${vp.name} asset never rated: no rating is offered`, /No rating of this asset is in force/.test(await text(page, ".ra-rating")) && !(await page.$(".ra-rating a")));
  await o.ctx.close();
}

async function asset(browser, base, vp) {
  const o = await open(browser, base, vp, "/research/asset/?id=" + world.rated), page = o.page;
  await sound(o, vp, "asset");
  const t = await text(page);
  ok(`${vp.name} asset: the lead names the dimensions that set the rating`, /The worst dimension sets this rating: /.test(t) && !/No dimension has enough evidence/.test(t));
  const facts = await page.innerText(".ra-facts");
  ok(`${vp.name} asset: its class reads as words`, /Classes\s+Protocol token/i.test(facts) && !/protocol_token/.test(facts), facts);
  ok(`${vp.name} asset: every part is served`, !/not served by the read API/.test(t), t.match(/not served.{0,20}/g));
  const peer = await page.waitForSelector(`[data-section="peers"] [data-peer="${world.stale}"]`, { timeout: 8000 }).then((e) => e.innerText(), () => "");
  ok(`${vp.name} asset: names its peer group and its one peer, with the peer's rating state`, /Protocol tokens: governance/.test(await text(page)) && /PL2/.test(peer) && !/null|undefined|\bNaN\b/.test(peer) && (await page.$$('[data-section="peers"] [data-peer]')).length === 1, peer);
  const dl = await page.$$eval("a[download]", (as) => as.map((a) => { const s = getComputedStyle(a); return { h: a.getAttribute("href"), c: s.color, b: s.backgroundColor }; }));
  ok(`${vp.name} asset: both downloads are links to this snapshot, with readable text`, dl.length === 2 && dl.every((d) => d.h.endsWith(world.riskSnapshot) && d.c !== d.b), dl);
  const thin = await page.$$eval("#ra-dims-table td, #ra-evidence-table td, #ra-evidence-table th", (c) => c.filter((e) => e.offsetParent && e.getBoundingClientRect().width < 60).length);
  ok(`${vp.name} asset: no table cell is squeezed below 60px`, thin === 0, thin);
  const beyond = await page.$$eval("#ra-dims-table, #ra-evidence-table", (t) => t.map((e) => e.closest(".dt-scroll")).map((e) => e.scrollWidth - e.clientWidth));
  ok(`${vp.name} asset: both tables fit without sideways scrolling`, beyond.length === 2 && beyond.every((n) => n <= 0), beyond);
  const [link] = await page.$$eval("a.defi-cite__link", (a) => a.map((x) => x.getAttribute("href")));
  await page.goto(base + link);
  await settled(page);
  await sound(o, vp, "rating record");
  ok(`${vp.name} rating record: opens the snapshot that was cited`, (await text(page)).includes(world.riskSnapshot));
  await o.ctx.close();
}

async function states(browser, base, vp) {
  const V = (page, sel) => page.$(sel).then(Boolean);
  for (const [name, status] of [["denied (403)", 403], ["too many requests (429)", 429], ["down (503)", 503]]) {
    const o = await open(browser, base, vp, "/research/", { over: () => ({ status }) });
    ok(`${vp.name} index ${name}: unavailable, no table, a way to try again`, await V(o.page, '#rs-results [data-state="unavailable"]') && !(await V(o.page, "#rs-table")) && await V(o.page, '#rs-results a:has-text("Try again")'));
    await sound(o, vp, "index " + name);
    await o.ctx.close();
  }
  let o = await open(browser, base, vp, "/research/?cohort=nft");
  ok(`${vp.name} index with no published ranking: says so, not an outage`, /No ranking has been published for NFT collections \(indicative value\)/.test(await text(o.page)) && !(await V(o.page, '#rs-results [data-state="unavailable"]')));
  await sound(o, vp, "index, empty");
  await o.ctx.close();

  // The empty cohort is not a dead end: another one can be picked.
  o = await open(browser, base, vp, "/research/?cohort=nft");
  ok(`${vp.name} index with no published ranking: the cohort list is filled and set`, JSON.stringify(await o.page.$$eval("#rs-cohort option", (x) => x.map((e) => e.value))) === '["fungible","rwa-distributed","rwa-represented","nft"]' && await o.page.inputValue("#rs-cohort") === "nft");
  const days = () => o.page.$$eval("#rs-asof option", (x) => x.map((e) => (e.selected ? "*" : "") + e.text + "=" + e.value).join("|"));
  ok(`${vp.name} index with no published ranking: the snapshot list says so`, await days() === "*None published=", await days());
  if (await o.page.isVisible("#rs-fold")) await o.page.click("#rs-fold"); // the lists are folded on a narrow screen
  await o.page.selectOption("#rs-cohort", "fungible"); await o.page.waitForSelector("#rs-table");
  ok(`${vp.name} index: picking another cohort loads it`, /ranked/.test(await text(o.page)));
  // Another cohort's dates are not offered here, where choosing one would lead nowhere.
  const listed = await days();
  await o.page.selectOption("#rs-cohort", "nft"); await o.page.waitForSelector('#rs-results [data-state="empty"]');
  ok(`${vp.name} index, back to the cohort without a ranking: the dates of the other one are gone`, listed === "*2026-11-02 (most recent)=" && await days() === "*None published=", { listed, now: await days() });
  await o.ctx.close();

  o = await open(browser, base, vp, "/research/?status=rated&sort=-severity");
  const shown = await o.page.$$eval("#rs-table tbody tr", (x) => x.map((e) => e.dataset.asset));
  ok(`${vp.name} index, status filter and severity sort: applied, and shown as set`, shown.includes(world.rated) && !shown.includes(world.unrated) && await o.page.inputValue("#rs-status") === "rated" &&
    await o.page.getAttribute('#rs-table th[data-key="severity"]', "aria-sort") === "descending", shown);
  await sound(o, vp, "index, filtered by status");
  await o.ctx.close();

  // Ratings down: the ranks stay, and no asset is called unrated.
  o = await open(browser, base, vp, "/research/?band=high&status=rated&sort=-severity", { over: (u) => u.pathname === "/api/v1/ratings" ? { status: 503 } : null });
  const down = await text(o.page);
  ok(`${vp.name} index, ratings down: ranks stay, and the page says why no rating is shown`, (await o.page.$$("#rs-table tbody tr")).length > 1 && /The rating service did not answer/.test(down) && /Not in this list/.test(down) && !(await o.page.$$eval("#rs-table tbody", (x) => /Not scored/.test(x[0].innerText))));
  ok(`${vp.name} index, ratings down: severity filters and sort are off`, await o.page.isDisabled("#rs-band") && await o.page.isDisabled("#rs-status") && !(await o.page.$('#rs-table th[data-key="severity"] button')));
  ok(`${vp.name} index, link with filters that cannot be applied: said, and not shown as set`, /That filter was not applied/.test(await text(o.page)) && /That order was not applied/.test(await text(o.page)) && await o.page.inputValue("#rs-band") === "");
  await sound(o, vp, "index, ratings down");
  await o.ctx.close();

  // Altered answers: the real body with one thing changed.
  const alter = (pathname, test, change) => async (u) => {
    if (u.pathname !== pathname || !test(u.searchParams)) return null;
    const b = await (await answer(world, u.pathname + u.search)).json(); change(b); return { status: 200, body: JSON.stringify(b) };
  };
  o = await open(browser, base, vp, "/research/", { over: alter("/api/v1/rankings/fungible/snapshots", () => true, (b) => b.data.unshift({ ...b.data[0], snapshot_id: "later", snapshot_at: "2026-11-09T00:00:00.000Z" })) });
  ok(`${vp.name} index, list set back: says an earlier snapshot is in use, and marks it current`, await V(o.page, '[data-banner="set-back"]') && /2026-11-02 \(current\)/.test(await o.page.$eval("#rs-asof option:checked", (e) => e.textContent)));
  await sound(o, vp, "index, list set back");
  await o.ctx.close();

  o = await open(browser, base, vp, "/research/?cohort=nft", { over: async (u) => {
    if (u.pathname !== "/api/v1/rankings/nft") return null;
    const b = await (await answer(world, "/api/v1/rankings/fungible?include=all")).json(); b.meta.coverage.snapshot.cohort = "nft";
    b.data.forEach((r) => { r.indicative_value = r.circulating_market_cap; delete r.circulating_market_cap; });
    return { status: 200, body: JSON.stringify(b) };
  } });
  const nft = await V(o.page, "#rs-table") ? await o.page.textContent("#rs-table") : "";
  ok(`${vp.name} index, NFT collections: the column, caption and each value say indicative, not a cap`, /Indicative value/.test(nft) && !/ranked by circulating|Circulating cap/i.test(nft) &&
    (await o.page.$$("#rs-table [data-indicative]")).length > 0 && /not a market capitalization/.test(await text(o.page)), nft.slice(0, 400));
  await sound(o, vp, "index, NFT");
  await o.ctx.close();

  const ev = `/api/v1/assets/${world.rated}/evidence`, undated = (q) => !q.get("as_of") && !q.get("snapshot");
  const newer = alter(ev, undated, (b) => Object.assign(b.data.snapshot, { snapshot_id: "f".repeat(64), as_of: "2027-01-01T00:00:00.000Z" }));
  for (const [name, url] of [["asset", "/research/asset/?id=" + world.rated + "&as_of=" + world.riskDay], ["rating record", `/research/rating/?id=${world.rated}&snapshot=${world.riskSnapshot}`]]) {
    o = await open(browser, base, vp, url, { over: newer });
    ok(`${vp.name} ${name}, newer rating in force: says superseded and links forward`, await V(o.page, name === "asset" ? '[data-banner="historical"]:has([data-superseded]) a' : '[data-banner="superseded"] a'));
    await sound(o, vp, name + ", superseded");
    await o.ctx.close();
    o = await open(browser, base, vp, url, { over: (u) => u.pathname === ev && undated(u.searchParams) ? { status: 503 } : null });
    ok(`${vp.name} ${name}, current rating unreadable: says it was not checked`, await V(o.page, '[data-banner="unknown"]') && !(await V(o.page, '[data-banner="superseded"], [data-superseded]')));
    await o.ctx.close();
  }
  o = await open(browser, base, vp, "/research/asset/?id=" + world.rated);
  const inputs = await o.page.$$eval("#ra-dims-table [data-input]", (x) => x.length);
  ok(`${vp.name} asset: a dimension with several inputs lists each`, inputs > 1, inputs);
  await o.ctx.close();
  o = await open(browser, base, vp, "/research/asset/?id=" + world.B);
  ok(`${vp.name} asset with an accepted correction: it is on the timeline`, /corrected from .+ to “ABD”/.test(await text(o.page)));
  await sound(o, vp, "asset, corrected");
  await o.ctx.close();

  o = await open(browser, base, vp, "/research/asset/?symbol=PL0", { over: () => ({ status: 503 }) });
  ok(`${vp.name} ticker lookup down: unavailable with a retry, not endless loading`, await V(o.page, '#ra-body [data-state="unavailable"] a') && !/No asset in the dataset/.test(await text(o.page)));
  await sound(o, vp, "ticker, down");
  await o.ctx.close();

  let cut = true;
  o = await open(browser, base, vp, "/research/asset/?id=" + world.rated, { over: () => cut ? "abort" : null });
  ok(`${vp.name} asset, connection cut: unavailable, not "not found", no figure`, await V(o.page, '#ra-body [data-state="unavailable"]') && !/not recorded|\/100/.test(await text(o.page)));
  cut = false;
  await o.page.reload(); await settled(o.page);
  ok(`${vp.name} asset, connection back: a reload recovers`, /The worst dimension sets this rating/.test(await text(o.page)));
  await o.ctx.close();

  o = await open(browser, base, vp, "/research/asset/?id=" + world.stale);
  ok(`${vp.name} asset with a stale input: no overall figure, reason in words`, /no overall rating/.test(await text(o.page)) && /out of date/.test(await text(o.page)) && !(await V(o.page, ".ra-big")));
  await sound(o, vp, "asset, stale");
  await o.ctx.close();

  o = await open(browser, base, vp, "/research/asset/?id=" + world.rated, { cleared: false });
  ok(`${vp.name} asset under the deployed licence register: values withheld and said so`, /withheld under source licence/i.test(await text(o.page)) && /Not shown/.test(await text(o.page)));
  await sound(o, vp, "asset, licence-withheld");
  await o.ctx.close();

  // Every node behind (#215): the value rests on supply read from a chain, and that reading is three days old.
  for (const [days, stale] of [[3, true], [1, false]]) {
    const at = lagging.readAt + days * 86400000, over = async (u) => { const r = await answer({ ...lagging, now: at }, u.pathname + u.search); return { status: r.status, body: await r.text() }; };
    o = await open(browser, base, vp, "/research/asset/?id=" + lagging.ranked, { over });
    const note = await o.page.$("[data-stale-block]"), words = note ? await note.innerText() : "", t = await text(o.page);
    if (stale) {
      ok(`${vp.name} asset, chain data out of date: marked stale with the block and its time, and the value stays`, /Stale/i.test(t) && /block 77\b/.test(words) && words.includes(new Date(lagging.readAt).toISOString().slice(0, 16).replace("T", " ") + " UTC") && /\$12,500/.test(t), { words, t: t.slice(0, 600) });
      ok(`${vp.name} asset, chain data out of date: the note is inside the screen`, await note?.evaluate((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.left >= 0 && r.right <= document.documentElement.clientWidth; }));
    } else ok(`${vp.name} asset, chain data caught up: no stale marker, the same value`, !note && !(await o.page.$('#ra-body [data-state="stale"]')) && /\$12,500/.test(t), t.slice(0, 600));
    await sound(o, vp, stale ? "asset, chain data stale" : "asset, chain data current");
    if (process.env.SHOT && ["390px", "1280px"].includes(vp.name)) await o.page.screenshot({ path: `${process.env.SHOT}/${stale ? "stale" : "current"}-${vp.width}.png` });
    await o.ctx.close();
    o = await open(browser, base, vp, "/research/", { over });
    ok(`${vp.name} index: the row of that asset ${stale ? "is marked stale" : "has no stale mark"}`, Boolean(await o.page.$('#rs-results [data-state="stale"]')) === stale, (await text(o.page)).slice(0, 600));
    await o.ctx.close();
  }

  for (const [name, url, re] of [["retired asset", "/research/asset/?id=" + world.tomb, /identifier is retired/], ["unknown asset", "/research/asset/?id=ast_00000000000000000000000000", /is recorded|No asset/]]) {
    o = await open(browser, base, vp, url);
    ok(`${vp.name} ${name}: explained`, re.test(await text(o.page)), (await text(o.page)).slice(0, 300));
    await sound(o, vp, name);
    await o.ctx.close();
  }
}

// The history of an asset moved by its inputs, by the model and left out for a day (#218).
async function history(browser, base, vp) {
  const { handleV1 } = await import("../worker/handlers/v1/index.js");
  const api = (over) => async (u) => {
    if (over && over(u.pathname)) return { status: 503 };
    const r = await handleV1(new Request("https://defiscoring.test" + u.pathname + u.search), { HEALTH_DB: past.db }, { now: () => past.now });
    return { status: r.status, body: await r.text() };
  };
  let o = await open(browser, base, vp, "/research/asset/?id=" + past.ids.input, { over: api() }), page = o.page;
  await sound(o, vp, "timeline");
  const li = await page.$$eval(".ra-tl > li", (l) => l.map((e) => ({ type: e.dataset.type || "gap", attr: e.querySelector("[data-attribution]")?.dataset.attribution || "", text: e.innerText, at: e.querySelector("time")?.getAttribute("datetime") })));
  ok(`${vp.name} timeline: a dated list, oldest first`, li.length > 8 && li.every((x, i) => x.at && (!i || Date.parse(x.at) >= Date.parse(li[i - 1].at))), li.map((x) => x.at));
  ok(`${vp.name} timeline: input-driven and model-driven changes are labelled apart`, li.some((x) => x.type === "band_changed" && x.attr === "Input-driven") && li.some((x) => x.type === "rating_withheld" && x.attr === "Model-driven"), li);
  ok(`${vp.name} timeline: the day left out is drawn as a gap`, li.filter((x) => x.type === "gap" && /Coverage gap/.test(x.text) && /not a flat line/.test(x.text)).length === 1, li.filter((x) => x.type === "gap"));
  await page.focus('input[name="tl-type"][value="rating_published"]');
  await page.keyboard.press("Space");
  ok(`${vp.name} timeline: the keyboard filter hides that type and keeps the gap`, !(await page.$('.ra-tl > li[data-type="rating_published"]')) && Boolean(await page.$(".ra-tl > li[data-gap]")) && Boolean(await page.$('.ra-tl > li[data-type="band_changed"]')));
  await o.ctx.close();
  o = await open(browser, base, vp, "/research/asset/?id=" + past.ids.thin, { over: api() });
  const t = await text(o.page);
  ok(`${vp.name} timeline: an asset never rated shows no score, on the page or in its history`, !(await o.page.$(".ra-big")) && !/\d\s*\/\s*100/.test(await o.page.innerText(".ra-tl")) && /No overall rating under/.test(t));
  await sound(o, vp, "timeline, never rated");
  await o.ctx.close();
  o = await open(browser, base, vp, "/research/asset/?id=" + past.ids.input, { over: api((p) => /timeline$/.test(p)) });
  ok(`${vp.name} timeline down: said so, the rest of the page stays`, !(await o.page.$(".ra-tl")) && /Timeline/.test(await text(o.page)) && Boolean(await o.page.$("#ra-dims")) && Boolean(await o.page.$('[aria-labelledby="ra-tl-h"] [data-state="unavailable"]')));
  await o.ctx.close();
}

// An answer that arrives after the reader has moved on. Its figures belong to
// another address, so they must not replace what the present address shows.
async function late(browser, base, vp) {
  const { handleV1 } = await import("../worker/handlers/v1/index.js");
  // `hold(u, n)` says which request to keep back (n: how many of that path came before).
  async function visit(url, hold) {
    let release, held = 0; const gate = new Promise((r) => { release = r; }), seen = {};
    const over = async (u) => {
      const n = seen[u.pathname] = (seen[u.pathname] || 0) + 1;
      if (hold(u, n)) { held++; await gate; }
      const r = await handleV1(new Request("https://defiscoring.test" + u.pathname + u.search), { HEALTH_DB: past.db }, { now: () => past.now });
      return { status: r.status, body: await r.text() };
    };
    const o = await open(browser, base, vp, url, { over });
    return { o, page: o.page, finish: async () => {
      await o.page.waitForFunction(() => /loading/i.test(document.querySelector('[data-state="loading"]')?.dataset.state || ""), null, { timeout: 8000 });
      await o.page.goBack(); await settled(o.page);
      // The page announces its result one frame after it draws it, and that text is part of the view.
      await o.page.waitForFunction(() => document.querySelector("[data-defi-live]")?.textContent, null, { timeout: 8000 });
      const before = await text(o.page);
      release(); await o.page.waitForTimeout(700); await settled(o.page);
      const after = await text(o.page); await o.ctx.close();
      return { held, before, after };
    } };
  }
  const id = past.ids.model, day = new Date(past.now - 5 * 864e5).toISOString().slice(0, 10), same = (r) => r.held > 0 && r.after === r.before;
  let v = await visit(`/research/asset/?id=${id}`, (u) => u.searchParams.has("as_of"));
  await v.page.evaluate((u) => { history.pushState(null, "", u); dispatchEvent(new PopStateEvent("popstate")); }, `/research/asset/?id=${id}&as_of=${day}`); // what Forward does
  let r = await v.finish();
  ok(`${vp.name} asset: Back during a slow dated read keeps the current snapshot on the page`, same(r) && !/Historical snapshot/.test(r.after), { held: r.held, after: r.after.slice(0, 300) });

  const two = `${id},${past.ids.input}`;
  v = await visit(`/research/compare/?ids=${two}`, (u) => u.pathname.endsWith("/compare") && !u.searchParams.get("ids").includes(","));
  await v.page.click(`#rc-table [data-remove="${past.ids.input}"]`);
  r = await v.finish();
  ok(`${vp.name} compare: Back during a slow read keeps both assets`, same(r) && /2 assets side by side/.test(r.after), { held: r.held, after: r.after.slice(0, 300) });

  v = await visit("/research/changelog/", (u, n) => u.pathname.endsWith("/methodology/changes") && n === 2);
  await v.page.selectOption("#rl-type", "policy");
  r = await v.finish();
  ok(`${vp.name} changelog: Back during a slow read keeps all changes`, same(r) && !/No policy change/.test(r.after), { held: r.held, after: r.after.slice(0, 300) });
}

// The methodology changelog and the rating record that links to it (#220).
async function changes(browser, base, vp) {
  const { handleV1 } = await import("../worker/handlers/v1/index.js");
  const over = (down) => async (u) => {
    if (down && /methodology/.test(u.pathname)) return { status: 503 };
    const r = await handleV1(new Request("https://defiscoring.test" + u.pathname + u.search), { HEALTH_DB: past.db }, { now: () => past.now });
    return { status: r.status, body: await r.text() };
  };
  let o = await open(browser, base, vp, "/research/changelog/", { over: over() }), page = o.page;
  await sound(o, vp, "changelog");
  ok(`${vp.name} changelog: lists the recorded model changes, newest first, with the change note`, (await page.$$("[data-entry]")).length === 3 && /withdrawn/.test(await page.innerText("[data-entry]")) && /Redemption becomes required/.test(await text(page)) && /No change note was recorded/.test(await text(page)));
  await page.focus("#rl-type");
  await page.selectOption("#rl-type", "policy");
  // The list empties while the answer loads, so wait for the message itself.
  await page.waitForFunction(() => !document.querySelector("[data-entry]") && /No policy change has been recorded/.test(document.body.innerText), null, { timeout: 8000 }).catch(() => {});
  ok(`${vp.name} changelog: a type with no record says so and offers all changes`, /No policy change has been recorded/.test(await text(page)) && /type=policy/.test(page.url()) && Boolean(await page.$('#rl-body a[href="/research/changelog/"]')));
  await o.ctx.close();
  o = await open(browser, base, vp, `/research/rating/?id=${past.ids.model}&snapshot=${past.snapshots[7]}`, { over: over() });
  const link = await o.page.$eval('[data-section="changelog"] a[href*="#cl-"]', (a) => a.getAttribute("href")).catch(() => null);
  ok(`${vp.name} rating record: links to the changes behind its model version`, Boolean(link), (await text(o.page)).slice(-500));
  await o.page.goto(base + link);
  await settled(o.page);
  ok(`${vp.name} changelog: that link lands on its entry and moves focus there`, "#" + (await o.page.evaluate(() => document.activeElement.id)) === new URL(o.page.url()).hash, link);
  await o.ctx.close();
  o = await open(browser, base, vp, "/research/changelog/", { over: over(true) });
  ok(`${vp.name} changelog down: unavailable with a way to retry, not "no changes"`, /Try again/.test(await text(o.page)) && !/No change has been recorded/.test(await text(o.page)));
  await o.ctx.close();
}

// A rating served without its dimensions, for a reason that is no reviewer's; and an address with a stray mark.
async function bare(browser, base, vp) {
  const over = async (u) => {
    if (!/\/evidence$/.test(u.pathname)) return null;
    const r = await answer(world, u.pathname + u.search), b = await r.json(), s = b.data.snapshot;
    s.dimensions = []; s.rating = { ...s.rating, status: "withheld", value: null, band: null, reasons: ["insufficient_coverage"], withheld_reason: "insufficient_coverage" };
    return { status: 200, body: JSON.stringify(b) };
  };
  const o = await open(browser, base, vp, `/research/asset/?id=${world.rated}.%20`, { over });
  const part = await o.page.$eval('[aria-labelledby="ra-drivers-h"]', (e) => e.innerText).catch(() => "");
  ok(`${vp.name} asset: an identifier followed by a full stop and a space still opens the asset`, Boolean(await o.page.$(".ra-rating")), (await text(o.page)).slice(0, 200));
  ok(`${vp.name} asset without dimensions: not said to be held by a reviewer, nor its evidence to be missing`, /carries no dimensions/.test(part) && !/reviewer/.test(part) && !/reviewer withholds|No evidence has been collected/.test(await text(o.page)), part);
  await sound(o, vp, "asset without dimensions");
  await o.ctx.close();
}

// A rating that was replaced, left out of the newest snapshot, or whose model version was withdrawn.
async function ended(browser, base, vp) {
  const from = (w) => async (u) => { const r = await answer(w, u.pathname + u.search); return { status: r.status, body: await r.text() }; };
  const note = (page) => page.$$eval("[data-not-in-force]", (n) => n.map((e) => e.innerText.trim()).join(" | "));
  let o = await open(browser, base, vp, "/research/asset/?id=" + reissued.A, { over: from(reissued) });
  const links = await o.page.$$eval(".ra-tl a", (a) => a.filter((x) => /snapshot=/.test(x.href)).map((x) => [x.innerText, x.getAttribute("href")]));
  ok(`${vp.name} history: a rating and its reissue of the same day have links of their own, told apart by their words`, links.length === 2 && links[0][0] !== links[1][0] && links.some((l) => l[1].includes(reissued.first)) && links.some((l) => l[1].includes(reissued.second)), links);
  await o.page.goto(base + links.find((l) => l[1].includes(reissued.first))[1]);
  await settled(o.page);
  const link = await o.page.$eval("[data-permalink]", (a) => a.getAttribute("href"));
  ok(`${vp.name} replaced rating: opened itself, says when it was published and that a newer one exists`, link.includes(reissued.first) && /published 2026-12-01/.test(await text(o.page)) && /A newer rating/.test(await text(o.page)), link);
  await sound(o, vp, "replaced rating");
  await o.page.goto(base + "/research/rating/?id=" + reissued.A + "&snapshot=" + reissued.second);
  await settled(o.page);
  ok(`${vp.name} reissued record: the day it was published is not its own date, and its details lead to the same snapshot`, /published|2026-12-08/.test(await text(o.page)) && /2026-12-08/.test(await text(o.page)) && (await o.page.getAttribute("[data-detail]", "href")).endsWith("&snapshot=" + reissued.second));
  await sound(o, vp, "reissued record");
  await o.ctx.close();

  o = await open(browser, base, vp, "/research/asset/?id=" + gone.B + "&as_of=2026-12-01", { over: from(gone) });
  ok(`${vp.name} left out of the newest snapshot: the dated page says it is not in force now`, /Not in force now\. No rating of this asset is in force\./.test(await note(o.page)), await note(o.page));
  await sound(o, vp, "dated page, not in force");
  await o.page.goto(base + "/research/rating/?id=" + gone.B + "&snapshot=" + gone.first);
  await settled(o.page);
  ok(`${vp.name} left out of the newest snapshot: the record and its citation say so`, Boolean(await o.page.$('[data-banner="not-in-force"]')) && /no longer in force/.test(await o.page.$eval("#research-rating", (e) => e.textContent)));
  await sound(o, vp, "record, not in force");
  await o.page.goto(base + `/research/compare/?ids=${gone.A},${gone.B}&as_of=2026-12-01`);
  await settled(o.page);
  ok(`${vp.name} left out of the newest snapshot: the dated comparison marks that asset only`, (await note(o.page)) === "Not in force now", await note(o.page));
  await sound(o, vp, "dated comparison, not in force");
  await o.ctx.close();

  o = await open(browser, base, vp, "/research/", { over: from(off) });
  const row = await o.page.innerText(`#rs-table tr[data-asset="${off.rated}"]`);
  ok(`${vp.name} index: a rating of a withdrawn model version says so and that it is not in force`, /Model version withdrawn, not in force/.test(row), row);
  await sound(o, vp, "index, withdrawn");
  await o.ctx.close();
}

async function compare(browser, base, vp) {
  const url = (ids) => "/research/compare/?ids=" + ids.join(",");
  let o = await open(browser, base, vp, url([world.rated, world.stale])), page = o.page;
  await page.waitForSelector("#rc-table", { timeout: 8000 }).catch(() => {});
  await sound(o, vp, "compare");
  ok(`${vp.name} compare: two peers pass all four checks`, (await page.$$('.rc-checks [data-ok="true"]')).length === 4 && !(await page.$('.rc-checks [data-ok="false"]')), await text(page));
  // Keyboard: pick an asset outside the group and add it.
  await page.focus("#rc-pick");
  ok(`${vp.name} compare: the picker keeps assets outside the group apart, with the reason`, /not a peer: in Stablecoins: fiat backed/.test(await page.textContent("#rc-pick")) && /Not peers of/.test(await page.getAttribute("#rc-pick optgroup:last-child", "label")));
  await page.selectOption("#rc-pick", world.unrated);
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await page.waitForSelector('#rc-banners [data-check="peer_group"]', { timeout: 8000 }).catch(() => {});
  const t = await text(page);
  ok(`${vp.name} compare: an asset of another group gives visible warnings and turns off the "Differs" marks`, /Not true peers/.test(t) && /No published rating for/.test(t) && !(await page.$("[data-differs]")), t.slice(0, 600));
  ok(`${vp.name} compare: the unrated asset has no figure and no blank date`, /No published rating/.test(await page.innerText("#rc-table")) && /Not dated/.test(await page.innerText("#rc-table")) && !/null|undefined|NaN/.test(t));
  ok(`${vp.name} compare: focus stays on the picker and the address holds all three, in order`, (await page.evaluate(() => document.activeElement.id)) === "rc-pick" && new URL(page.url()).searchParams.get("ids") === [world.rated, world.stale, world.unrated].join(","), page.url());
  await sound(o, vp, "compare, not peers");
  await page.goBack();
  await page.waitForSelector('.rc-checks [data-check="peer_group"][data-ok="true"]', { timeout: 8000 }).catch(() => {});
  ok(`${vp.name} compare: Back returns to the first two`, (await page.$$("#rc-table thead [data-subject]")).length === 2 || (await page.$$("#rc-table [data-subject]")).length === 2);
  await o.ctx.close();

  o = await open(browser, base, vp, url([world.rated, world.tomb, "ast_00000000000000000000000000"]));
  ok(`${vp.name} compare: a retired and an unknown identifier are explained, not tabulated`, Boolean(await o.page.$('[data-subject-problem="tombstoned"]')) && Boolean(await o.page.$('[data-subject-problem="not_found"]')) && !/null|undefined/.test(await text(o.page)), (await text(o.page)).slice(0, 500));
  await sound(o, vp, "compare, problem assets");
  await o.ctx.close();

  o = await open(browser, base, vp, url([world.rated, world.stale]), { over: (p) => (/\/compare/.test(p) ? { status: 503 } : null) });
  ok(`${vp.name} compare: with the route down nothing is compared and there is a way to retry`, !(await o.page.$("#rc-table")) && /Try again/.test(await text(o.page)), (await text(o.page)).slice(0, 300));
  await o.ctx.close();
}

(async () => {
  H.requireBuilt("research/asset/index.html");
  const L = await import("./lib/research-live-world.mjs");
  world = await L.buildLiveWorld(); answer = L.answer;
  reissued = await L.buildEndedWorld({ reissue: true }); gone = await L.buildEndedWorld({ reissue: false });
  off = await L.buildLiveWorld(); L.withdrawModel(off, off.rated);
  const C = await import("./lib/chain-supply-world.mjs"), V = await import("./lib/v1-world.mjs");
  lagging = { ...(await V.buildV1World()), readAt: V.T + 10 * 86400000 };
  await C.publishChainSupply(lagging.db, { id: lagging.ranked, supply: "5000000000", decimals: 6, chain: "eip155:1", block: { number: 77, hash: "0x" + "ab".repeat(32), time: lagging.readAt } });
  const P = await import("./lib/timeline-world.mjs");
  past = { ...(await P.buildTimelineWorld()), now: P.NOW };
  const { assertLabel } = await import("../worker/lib/classification.js");
  const at = Date.parse("2026-11-10T00:00:00Z");
  for (const [id, label, subLabel] of [[world.rated, "protocol_token", "governance"], [world.stale, "protocol_token", "governance"], [world.unrated, "stablecoin", "fiat_backed"]]) {
    await assertLabel(world.db, { subjectId: id, label, subLabel, primary: true, effectiveAt: at }, { sourceRef: "steward", observedAt: at, recordedAt: at + 1000, recordedBy: "steward:fixture", evidenceLocator: "fixture:live-a11y#" + id, evidenceHash: null }, { reason: "compare fixture" });
  }
  const server = await H.serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  try {
    await Promise.all([VPS.slice(0, 2), VPS.slice(2, 4), VPS.slice(4)].map(async (g) => {
      for (const vp of g) { await journey(browser, base, vp); await asset(browser, base, vp); await states(browser, base, vp); await compare(browser, base, vp); await late(browser, base, vp); await history(browser, base, vp); await changes(browser, base, vp); await ended(browser, base, vp); await bare(browser, base, vp); }
    }));
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${T.passed}/${T.passed + T.failed} passed`);
  process.exit(T.failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
