#!/usr/bin/env node
// Public asset detail (#218) in a real Chromium, at 1280px and 390px, on the
// demo fixtures. Each #218 state is one case.
//
// Not part of `npm test` (needs a built site and a browser). CI runs it in the
// tests.yml site build job. Locally: npm run build && node test/research-asset-a11y.cjs
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");

const T = H.counter();
const ok = T.check;
const DIR = path.join(H.SITE, "assets/fixtures/research/assets");
const all = fs.readdirSync(DIR).map((f) => JSON.parse(fs.readFileSync(path.join(DIR, f), "utf8")));
const by = (name) => all.find((d) => d.asset.name === name).asset.asset_id;
const tomb = all.find((d) => d.asset.lifecycle.status === "tombstoned");
const ID = { AUR: by("Aurelia"), KEL: by("Kelvin Bridged AUR"), FLX: by("Fluxion"), TBL: by("Tessera Bill 2026"), CVO: by("Corvid Oracle"), TWC: by("Tidewater Credit"), MIN: by("Minnow") };

async function open(browser, base, vp, url, fixtureRoute) {
  const { ctx, page, errors } = await H.newPage(browser, base, { width: vp.width, height: vp.height });
  if (fixtureRoute) await ctx.route("**/assets/fixtures/research/assets/*", fixtureRoute);
  await page.goto(base + url);
  return { ctx, page, errors };
}
const settled = (page) => page.waitForFunction(() => {
  const b = document.getElementById("ra-body");
  return b && !b.hasAttribute("aria-busy") && !b.querySelector('[data-state="loading"]');
}, null, { timeout: 10000 });
const text = (page, sel) => page.$eval(sel, (el) => el.innerText);
const fits = (page, vp) => page.evaluate((w) => document.documentElement.scrollWidth <= w, vp.width);

async function rated(browser, base, vp) {
  const { ctx, page, errors } = await open(browser, base, vp, `/research/asset/?id=${ID.AUR}`);
  await settled(page);
  // The answer first: the rating stands above everything but the snapshot it is of.
  const top = await page.evaluate(() => ["#ra-asof", ".ra-rating", ".ra-actions .defi-watch", ".ra-facts", "#ra-drivers-h"].map((s) => Math.round(document.querySelector(s).getBoundingClientRect().top + scrollY)));
  ok(`${vp.name} AUR: rating first, then Watch, the facts and the drivers`, top.every((y, i) => i === 0 || top[i - 1] < y), top);
  const number = await page.$eval(".ra-big", (e) => Math.round(e.getBoundingClientRect().bottom + scrollY));
  ok(`${vp.name} AUR: the number is on the first screen`, vp.height < 800 || number < vp.height * 0.6, { number, screen: vp.height });
  const demo = await page.$eval('#ra-banners [data-state="demo"]', (e) => ({ text: e.innerText.replace(/\s+/g, " "), height: Math.round(e.getBoundingClientRect().height) }));
  ok(`${vp.name} AUR: the sample-data notice is short and says so without being opened`, /Demo data · Invented asset and figures, not market data\. Nothing here is a live rating\./.test(demo.text) && demo.height <= (vp.width < 600 ? 80 : 60), demo);
  const facts = await text(page, ".ra-facts");
  ok(`${vp.name} AUR: facts show rank and cap with as-of`, /#1/.test(facts) && /\$412,800,000,000/.test(facts) && (facts.match(/as of 2026-12-01/g) || []).length >= 2, facts);
  const closed = (await text(page, ".ra-rating")).replace(/\s+/g, " ");
  ok(`${vp.name} AUR: the number, what it means and its band are together`, /18 ?\/100 risk severity ?Low risk From 0 to 100: higher means more risk\./.test(closed), closed);
  ok(`${vp.name} AUR: one line names subject, as-of, model and horizon`, /Asset rating · as of 2026-12-01 · model asset-2026\.12-demo · 30-day horizon/.test(closed), closed);
  ok(`${vp.name} AUR: confidence and inputs covered, each with its meaning`, /CONFIDENCE High How sure the model is INPUTS COVERED 96% Share of the model's inputs that were observed/i.test(closed), closed);
  ok(`${vp.name} AUR: its class reads as words`, /Classes\s+Native crypto asset/i.test(facts), facts);
  ok(`${vp.name} AUR: no identifier beside the rating until it is asked for`, !/ast_|ds-demo/.test(closed + facts), closed + facts);
  await page.focus(".ra-about > summary");
  await page.keyboard.press("Enter");
  const rating = await text(page, ".ra-rating");
  ok(`${vp.name} AUR: "About this rating" names subject, identifier, direction, horizon, model, as-of and snapshot, with a permalink`,
    /SUBJECT\s*asset/i.test(rating) && rating.includes(ID.AUR) && /Higher severity means more risk/.test(rating) &&
    /30 days/.test(rating) && /MODEL\s*asset-2026\.12-demo/i.test(rating) && /2026-12-01 00:00 UTC/.test(rating) && /SNAPSHOT\s*ds-demo-2026-12-01/i.test(rating) &&
    await page.$eval("[data-permalink]", (a) => !!a.offsetParent && a.href === `${location.origin}/research/asset/?id=${new URLSearchParams(location.search).get("id")}&as_of=2026-12-01&snapshot=ds-demo-2026-12-01`), rating);
  // The sample snapshot is named by its date. Its own name is where a reader needs it: the record and the file.
  const named = await page.evaluate(() => {
    const c = document.getElementById("research-asset").cloneNode(true);
    c.querySelectorAll('.ra-about, [data-section="export"] .ra-lead .rs-id, [data-defi-live]').forEach((e) => e.remove());
    return (c.textContent.match(/.{0,40}(ds-demo|fixture|this build).{0,20}/gi) || []);
  });
  ok(`${vp.name} AUR: no fixture name or build talk in the text`, named.length === 0, named);
  const lead = await text(page, "[data-lead]");
  ok(`${vp.name} AUR: largest drivers in plain language (tie named together)`, /largest drivers, equal at 6\.0 of 18/.test(lead) && /Custody and control/.test(lead) && /Holder concentration/.test(lead), lead);
  const dims = await page.$$eval("tr[data-dim]", (trs) => trs.map((tr) => ({ ev: [...tr.querySelectorAll('a[href^="#ev_"]')].map((a) => a.getAttribute("href")), contrib: tr.querySelector("[data-contribution]").innerText })));
  const aurBody = await page.$eval("#research-asset", (e) => e.innerText);
  ok(`${vp.name} AUR: observation windows in words, not ISO codes`, /window \d+ days?/.test(aurBody) && !/window P\d/.test(aurBody), (aurBody.match(/window [^·\n]*/g) || []).slice(0, 3));
  ok(`${vp.name} AUR: every driver links to evidence that exists on the page`, dims.length === 4 &&
    (await page.evaluate((hrefs) => hrefs.every((h) => !!document.querySelector(h)), dims.flatMap((d) => d.ev))));
  const tl = await page.$$eval(".ra-tl li", (lis) => lis.map((li) => ({ t: li.querySelector("time")?.getAttribute("datetime"), type: li.dataset.type, attr: li.querySelector("[data-attribution]")?.dataset.attribution || null })));
  ok(`${vp.name} AUR: timeline is a dated list in order`, tl.length >= 3 && tl.every((x, i) => x.t && (i === 0 || tl[i - 1].t <= x.t)), tl);
  ok(`${vp.name} AUR: rating change marked model-driven`, tl.some((x) => x.type === "rating_published" && x.attr === "Model-driven"), tl);
  const dated = await page.$$eval(".ra-tl a", (as) => as.map((a) => [a.textContent, new URL(a.href).searchParams.get("as_of")]));
  ok(`${vp.name} AUR: each timeline link says the date it opens`, dated.length >= 2 && dated.every(([t, d]) => /^\d{4}-\d\d-\d\d$/.test(d) && t === `View this asset as of ${d}`), dated);
  const heads = await page.$$eval("h1, h2, h3", (hs) => hs.filter((h) => h.closest("#research-asset")).map((h) => h.tagName));
  ok(`${vp.name} AUR: headings form an outline (one h1, then h2s)`, heads[0] === "H1" && heads.filter((h) => h === "H1").length === 1 && heads.includes("H2"), heads);
  ok(`${vp.name} AUR: no horizontal page scroll`, await fits(page, vp));
  // On a narrow page a row becomes a card: nothing to scroll sideways inside
  // the table either, and the three figures of a dimension stay on one line.
  const tables = await page.$$eval("#ra-dims-table, #ra-evidence-table", (ts) => ts.map((t) => {
    const box = t.closest(".dt-scroll");
    return { id: t.id, beyond: box.scrollWidth - box.clientWidth,
      cut: [...t.querySelectorAll("tbody th, tbody td")].filter((c) => c.scrollWidth > c.clientWidth + 1).map((c) => c.dataset.label),
      figures: [...t.tBodies[0].rows].map((r) => [...r.querySelectorAll("td.num")].map((c) => Math.round(c.getBoundingClientRect().bottom))) };
  }));
  ok(`${vp.name} AUR: both tables fit their region, no cell is cut`, tables.length === 2 && tables.every((t) => t.beyond <= 0 && !t.cut.length), tables);
  ok(`${vp.name} AUR dims: severity, weight and contribution share one line`, tables[0].figures.length === 4 && tables[0].figures.every((f) => f.length === 3 && new Set(f).size === 1), tables[0].figures);

  // Dimensions through the shared table (#535): complete list, opens in the
  // published order, sorts by keyboard, published strings kept as published.
  const dimOrder = () => page.$$eval("#ra-dims-table tbody tr", (trs) => trs.map((tr) => tr.dataset.dim));
  const published = await dimOrder();
  const region = await page.$eval("#ra-dims .dt-scroll", (r) => ({ role: r.getAttribute("role"), tab: r.tabIndex, scrolls: r.scrollWidth > r.clientWidth || r.scrollHeight > r.clientHeight, cap: document.getElementById(r.getAttribute("aria-labelledby"))?.textContent || "" }));
  ok(`${vp.name} AUR dims: table in a region named by its caption, a Tab stop exactly while it scrolls`, region.role === "region" && region.tab === (region.scrolls ? 0 : -1) && /Dimensions of the asset-2026\.12-demo model/.test(region.cap), region);
  ok(`${vp.name} AUR dims: no sort applied on open`, !(await page.$("#ra-dims-table th[aria-sort]")));
  await page.focus('#ra-dims-table th[data-col="contribution"] .dt-sort');
  await page.keyboard.press("Enter");
  const contribs = await page.$$eval("#ra-dims-table tbody tr [data-contribution]", (cs) => cs.map((c) => c.innerText.trim()));
  ok(`${vp.name} AUR dims: Enter sorts contribution, largest first, aria-sort descending`,
    (await page.$eval('#ra-dims-table th[data-col="contribution"]', (th) => th.getAttribute("aria-sort"))) === "descending" &&
    contribs.every((c, i) => i === 0 || Number(contribs[i - 1]) >= Number(c)), contribs);
  ok(`${vp.name} AUR dims: contributions shown exactly as published`, contribs.includes("6.0"), contribs);
  ok(`${vp.name} AUR dims: focus stays on the sort button`, await page.evaluate(() => document.activeElement.matches('th[data-col="contribution"] .dt-sort')));
  await page.waitForFunction(() => /Sorted by Contribution/.test((document.querySelector("#research-asset [data-defi-live]") || {}).textContent || ""), null, { timeout: 3000 }).catch(() => {});
  ok(`${vp.name} AUR dims: sort announced in the page's one live region`, /Sorted by Contribution \(points\), descending\./.test(await page.$eval("#research-asset [data-defi-live]", (l) => l.textContent)) &&
    (await page.$$eval("#research-asset [data-defi-live]", (l) => l.length)) === 1);
  await page.keyboard.press("Enter");
  const asc = await page.$$eval("#ra-dims-table tbody tr [data-contribution]", (cs) => cs.map((c) => Number(c.innerText.trim())));
  ok(`${vp.name} AUR dims: second Enter sorts ascending`, asc.every((c, i) => i === 0 || asc[i - 1] <= c), asc);
  ok(`${vp.name} AUR dims: same four dimensions, evidence links intact after sorting`, (await dimOrder()).slice().sort().join() === published.slice().sort().join() &&
    (await page.$$eval("#ra-dims-table a[href^='#ev_']", (as) => as.every((a) => !!document.querySelector(a.getAttribute("href"))))));

  // Earlier snapshot by keyboard; URL updates; reload reproduces.
  await page.focus("#ra-asof");
  await page.selectOption("#ra-asof", "2026-11-24");
  await page.waitForFunction(() => /2026-11-24/.test((document.querySelector(".ra-rating") || {}).innerText || ""), null, { timeout: 5000 });
  const r1 = await text(page, ".ra-rating");
  ok(`${vp.name} AUR as-of: earlier snapshot re-renders with its model and band`, /21/.test(r1) && /Moderate risk/.test(r1) && /asset-2026\.11-demo/.test(r1), r1);
  ok(`${vp.name} AUR as-of: URL carries as_of and focus stays on the selector`, /as_of=2026-11-24/.test(page.url()) && (await page.evaluate(() => document.activeElement.id)) === "ra-asof");
  ok(`${vp.name} AUR as-of: historical banner`, /Historical snapshot/.test(await text(page, "#ra-banners")));
  await page.reload();
  await settled(page);
  ok(`${vp.name} AUR as-of: reload reproduces the earlier snapshot`, /asset-2026\.11-demo/.test(await text(page, ".ra-rating")));

  // Timeline filter by keyboard.
  await page.focus('input[name="tl-type"][value="model_version_changed"]');
  await page.keyboard.press("Space");
  ok(`${vp.name} AUR: timeline filter hides a type and keeps focus`, (await page.$$('.ra-tl li[data-type="model_version_changed"]')).length === 0 &&
    (await page.evaluate(() => document.activeElement.value)) === "model_version_changed");
  ok(`${vp.name} AUR: no page errors`, errors.length === 0, errors);
  ok(`${vp.name} AUR: no "Sort by" bar on a table that cannot be sorted`, (await H.emptySortBars(page)).length === 0, await H.emptySortBars(page));
  await ctx.close();
}

const focusOnH1 = (page) => page.waitForFunction(() => document.activeElement && document.activeElement.tagName === "H1", null, { timeout: 5000 }).then(() => true, () => false);

// #136/#139: focus lands on the view's heading after a cold deep link and after
// back/forward; an in-page as-of change keeps focus on its own control.
async function focus(browser, base, vp) {
  const { ctx, page } = await H.newPage(browser, base, { width: vp.width, height: vp.height });
  await page.goto(base + `/research/asset/?id=${ID.AUR}&as_of=2026-11-24`);
  await settled(page);
  ok(`${vp.name} deep link: focus on the heading`, await focusOnH1(page));
  ok(`${vp.name} focused heading is the view's title`, /Aurelia/.test(await page.evaluate(() => document.activeElement.textContent)));
  const ring = await page.evaluate(() => { const c = getComputedStyle(document.activeElement); return [c.outlineStyle, c.boxShadow]; });
  ok(`${vp.name} focused heading draws no ring: it is where reading starts, not a control`, ring.join() === "none,none", ring);
  await page.goto(base + `/research/asset/?id=${ID.FLX}`);
  await settled(page);
  await page.goBack();
  await settled(page);
  ok(`${vp.name} back: focus on the restored view's heading`, await focusOnH1(page) && /Aurelia/.test(await page.evaluate(() => document.activeElement.textContent)));
  await ctx.close();
}

async function cases(browser, base, vp) {
  let o = await open(browser, base, vp, `/research/asset/?id=${ID.KEL}`);
  await settled(o.page);
  ok(`${vp.name} KEL: input-driven change and kept correction`, /Input-driven/.test(await text(o.page, ".ra-tl")) && /Amends an earlier entry/.test(await text(o.page, ".ra-tl")));
  ok(`${vp.name} KEL: wrapper and migration relationships link to their assets`, (await o.page.$$(".ra-facts a[href*='id=ast_']")).length === 2);
  await o.ctx.close();

  o = await open(browser, base, vp, `/research/asset/?id=${ID.FLX}`);
  await settled(o.page);
  const body = await text(o.page, "#research-asset");
  const rating = await text(o.page, ".ra-rating");
  ok(`${vp.name} FLX withheld: no overall number or scale anywhere, title included`,
    !/\/100|0 to 100/.test(body) && /Not scored/.test(rating) && !/\d/.test((await o.page.title()).replace(/DeFi Scoring/, "")) &&
    !/\d/.test(await o.page.$eval(".ra-rating__value", (e) => e.innerText)), { title: await o.page.title() });
  ok(`${vp.name} FLX withheld: reason given, dimensions and evidence withheld`, /reviewer/.test(rating) && (await o.page.$$("tr[data-dim]")).length === 0 &&
    !!(await o.page.$('#ra-body [data-state="withheld"]')));
  const meta = await o.page.$$eval('meta[property^="og:"], meta[name^="twitter:"], meta[name="description"]', (ms) => ms.map((m) => m.content).join(" "));
  {
    const g = await open(browser, base, vp, `/research/asset/?id=${ID.AUR}&as_of=garbage`);
    await g.page.waitForFunction(() => /not a date/.test(document.getElementById("research-asset").innerText), null, { timeout: 8000 }).catch(() => {});
    const gt = await text(g.page, "#research-asset");
    ok(`${vp.name} AUR as_of=garbage: says it is not a date, shows no rating`, /'garbage' is not a date/.test(gt) && !/\/100/.test(gt), gt.slice(0, 200));
    await g.ctx.close();
  }
  ok(`${vp.name} FLX withheld: no internal reason code anywhere on the page`, !/override_withholding/.test(body));
  ok(`${vp.name} FLX withheld: model version and methodology link kept`, /asset-/.test(rating) && (await o.page.getAttribute("#ra-body [data-methodology]", "href")) === "/methodology/#model-versioning");
  ok(`${vp.name} FLX withheld: share metadata carries no score`, !/\b\d{1,3}\s*\/\s*100\b/.test(meta) && !/severity \d/.test(meta), meta);
  await o.ctx.close();

  o = await open(browser, base, vp, `/research/asset/?id=${ID.TBL}`);
  await settled(o.page);
  const tblRow = await text(o.page, 'tr[data-dim="reserve_attestation"]');
  ok(`${vp.name} TBL26 partial: insufficient dimension shows status, no value and no evidence`, /Rating withheld|No value/.test(tblRow) && /No evidence/.test(tblRow), tblRow);
  ok(`${vp.name} TBL26 partial: no dimension shows a contribution`, await o.page.$$eval("[data-contribution]", (cs) => cs.every((c) => !/\d/.test(c.innerText))));
  for (const dir of ["descending", "ascending"]) {
    await o.page.focus('#ra-dims-table th[data-col="severity"] .dt-sort');
    await o.page.keyboard.press("Enter");
    const rows = await o.page.$$eval("#ra-dims-table tbody tr", (trs) => trs.map((tr) => ({ dim: tr.dataset.dim, none: !!tr.querySelector('td[data-label^="Severity"][data-status]') })));
    const firstNone = rows.findIndex((r) => r.none);
    ok(`${vp.name} TBL26 dims: severity ${dir}, rows with no value last`,
      (await o.page.$eval('#ra-dims-table th[data-col="severity"]', (th) => th.getAttribute("aria-sort"))) === dir &&
      firstNone >= 0 && rows.slice(firstNone).every((r) => r.none), rows);
  }
  await o.ctx.close();

  o = await open(browser, base, vp, `/research/asset/?id=${ID.CVO}`);
  await settled(o.page);
  ok(`${vp.name} CVO: source disagreement flagged with both values and the rule`, /Sources disagree/.test(await text(o.page, "[data-disagreement]")) &&
    /\$10,000,000/.test(await text(o.page, "[data-disagreement]")) && /Counterevidence/.test(await text(o.page, "#ra-body")));
  await o.ctx.close();
  o = await open(browser, base, vp, `/research/asset/?id=${ID.CVO}`, async (route) => {
    const r = await route.fetch(), d = await r.json(), amounts = ["-123", "-1234.5"];
    const walk = (x) => { if (x && typeof x === "object") { if (x.disagreement) x.disagreement.sources.forEach((q, i) => { q.value = amounts[i % 2]; q.unit = "USD"; }); Object.values(x).forEach(walk); } };
    walk(d);
    return route.fulfill({ response: r, json: d });
  });
  await settled(o.page);
  ok(`${vp.name} amounts below zero: the sign before the currency, commas only between digits`, /-\$123 vs .*-\$1,234\.5/.test(await text(o.page, "[data-disagreement]")), await text(o.page, "[data-disagreement]"));
  await o.ctx.close();

  o = await open(browser, base, vp, `/research/asset/?id=${ID.TWC}`);
  await settled(o.page);
  const gap = await o.page.$(".ra-tl li[data-gap]");
  ok(`${vp.name} TWC: coverage gap drawn as a gap entry between its neighbours`, !!gap && /not a flat line/.test(await gap.innerText()) &&
    (await o.page.$$eval(".ra-tl li", (lis) => { const i = lis.findIndex((l) => l.hasAttribute("data-gap")); return i > 0 && i < lis.length - 1; })));
  ok(`${vp.name} TWC: stale dimension and stale evidence labelled`, /Stale/.test(await text(o.page, 'tr[data-dim="custody_control"]')) && /Stale/.test(await text(o.page, "#ra-evidence-h + div")));
  await o.ctx.close();

  o = await open(browser, base, vp, `/research/asset/?id=${ID.MIN}`);
  await settled(o.page);
  ok(`${vp.name} MIN: unranked with reason, no evidence yet, timeline empty`, /Unranked/.test(await text(o.page, ".ra-facts")) && /supply is not published/.test(await text(o.page, ".ra-facts")) &&
    /No evidence is shown for this rating/.test(await text(o.page, "#ra-body")) && /Nothing has been recorded/.test(await text(o.page, "#ra-body")));
  await o.ctx.close();

  o = await open(browser, base, vp, "/research/asset/?symbol=KEL");
  await settled(o.page);
  const links = await o.page.$$eval(".ra-disambig a", (as) => as.map((a) => a.getAttribute("href")));
  ok(`${vp.name} ambiguous ticker: lists both assets and chooses neither`, links.length === 2 && links.every((h) => /id=ast_/.test(h)) && !(await o.page.$(".ra-rating")));
  const kinds = await o.page.$$eval(".ra-disambig li", (l) => l.map((e) => e.textContent.split(" · ").pop()));
  ok(`${vp.name} ambiguous ticker: each asset's class reads as words`, kinds.length === 2 && kinds.some((k) => k.startsWith("Bridged")) && kinds.every((k) => /^[A-Z][A-Za-z ,-]+$/.test(k)), kinds);
  await o.ctx.close();

  o = await open(browser, base, vp, "/research/asset/?id=ast_00000000000000000000000000");
  await settled(o.page);
  ok(`${vp.name} not found: labelled, link back to the index, no rating`, /Asset not found/.test(await o.page.title()) && !!(await o.page.$('#ra-body a[href="/research/"]')) && !(await o.page.$(".ra-rating")));
  await o.ctx.close();
  // Nor a registry record under "Asset not found", also once the registry is live.
  {
    const { ctx, page, errors } = await H.newPage(browser, base, { width: vp.width, height: vp.height });
    await page.addInitScript(() => { window.DEFI_REGISTRY_LIVE = true; });
    await page.goto(base + "/research/asset/?id=ast_00000000000000000000000000");
    await settled(page);
    await page.waitForLoadState("load");
    const shown = await text(page, "#research-asset");
    ok(`${vp.name} not found, registry live: no registry record under it`, /Asset not found/.test(shown) && !/registry/i.test(shown) && !errors.length, { shown, errors });
    // The asset exists and only the snapshot asked for is missing: named as such,
    // with the way to one that exists. Its registry record does not depend on it.
    for (const [q, title, detail] of [["&as_of=2020-01-01", "No snapshot on or before 2020-01-01", "No snapshot of Aurelia was published on or before 2020-01-01."],
      ["&as_of=yesterday", "Date not understood", "'yesterday' is not a date (YYYY-MM-DD)."], ["&snapshot=none", "Snapshot not found", "No rating of Aurelia was published in snapshot none."]]) {
      await page.goto(base + `/research/asset/?id=${ID.AUR}${q}`);
      await settled(page);
      await page.waitForLoadState("load");
      const s = await page.evaluate(() => [document.querySelector("h1").textContent, document.title.split(" — ")[0], document.getElementById("ra-crumb").textContent]);
      ok(`${vp.name} known asset, ${q}: heading, tab and trail say what is missing, not that the asset is`, s.every((x) => x === title) && (await text(page, "#ra-body")).includes(detail) && !/Asset not found/.test(await text(page, "body")), s);
      ok(`${vp.name} known asset, ${q}: its registry record stays`, (await page.isVisible("#rg-panel")) && (await page.locator("#research-asset").getAttribute("data-no-snapshot")) === "" && (await page.locator("#research-asset").getAttribute("data-not-found")) === null);
      await page.click('#ra-body a:has-text("Open the most recent snapshot")');
      await page.waitForSelector(".ra-rating", { timeout: 10000 }).catch(() => {});
      ok(`${vp.name} known asset, ${q}: the most recent snapshot is one press away`, (await page.textContent("h1")) === "Aurelia (AUR)" && !!(await page.$(".ra-big")) && (await page.locator("#research-asset").getAttribute("data-no-snapshot")) === null);
    }
    await ctx.close();
  }

  // A word of the record that this page does not know is never printed.
  o = await open(browser, base, vp, `/research/asset/?id=${ID.FLX}`, async (route) => {
    const r = await route.fetch(), d = await r.json();
    for (const s of Object.values(d.snapshots)) Object.assign(s.rating, { confidence: "very_sure", withheld_reason: "new_code" });
    d.asset.subject_type = "new_kind";
    d.timeline.events[0].type = "new_event";
    return route.fulfill({ response: r, json: d });
  });
  await settled(o.page);
  await o.page.click(".ra-about > summary");
  const odd = await text(o.page, ".ra-rating");
  ok(`${vp.name} codes without words: said in general, never printed`, !/very_sure|new_code|new_kind/.test(odd) && /The recorded reason has no description yet/.test(odd) && /CONFIDENCE\s*Not described here/i.test(odd) && /SUBJECT\s*Not described here/i.test(odd), odd);
  const oddEvent = await o.page.$eval('section[aria-labelledby="ra-tl-h"]', (e) => e.innerText.replace(/\s+/g, " "));
  ok(`${vp.name} codes without words: an event has the same general words in the timeline and in the list of types`, !/new_event/.test(oddEvent) && (oddEvent.match(/Other change/g) || []).length === 2, oddEvent);
  await o.ctx.close();

  // An evidence title that is a figure reads as the dimensions table writes it.
  // Every other title is shown as published.
  const titles = { "Depth: 5200000 USD": "Depth: $5,200,000", "5200000.50 USD": "$5,200,000.50", "Holder share: 10.0 %": "Holder share: 10.0%", "Upgrade delay: 29 hours": "Upgrade delay: 29 hours",
    "Depth: 4,100,000 USD": "Depth: 4,100,000 USD", "Depth: -5200 USD": "Depth: -5200 USD", "Depth: no value USD": "Depth: no value USD", "Depth fell to 5200000 USD": "Depth fell to 5200000 USD", "a: b: 10 %": "a: b: 10 %", "<b>x</b>: 10 %": "<b>x</b>: 10%" };
  o = await open(browser, base, vp, `/research/asset/?id=${ID.AUR}`, async (route) => {
    const r = await route.fetch(), d = await r.json();
    for (const s of Object.values(d.snapshots || {})) s.evidence = Object.keys(titles).map((t, i) => Object.assign({}, s.evidence[0], { id: "obs_" + i, summary: t }));
    return route.fulfill({ response: r, json: d });
  });
  await settled(o.page);
  const said = await o.page.$$eval("#ra-evidence-table tbody th", (c) => c.map((e) => e.firstChild.nodeValue));
  ok(`${vp.name} evidence titles: a figure is written as in the dimensions table, the rest as published`, JSON.stringify(said) === JSON.stringify(Object.values(titles)), said);
  await o.ctx.close();

  // What was typed can be searched for, unless the index search would not cover it.
  const ways = async (id) => {
    o = await open(browser, base, vp, `/research/asset/?id=${encodeURIComponent(id)}`);
    await settled(o.page);
    const links = await o.page.$$eval("#ra-body a", (as) => as.map((a) => [a.textContent, a.getAttribute("href")]));
    const rated = !!(await o.page.$(".ra-rating"));
    await o.ctx.close();
    return JSON.stringify(rated ? "a rating" : links);
  };
  const back = ["Back to the index", "/research/"];
  ok(`${vp.name} not found, a name typed: a search for it on the index, and the way back`, await ways("bitcoin") === JSON.stringify([['Search the index for "bitcoin"', "/research/?q=bitcoin"], back]), await ways("bitcoin"));
  ok(`${vp.name} not found, markup typed: shown as text and escaped in the link`, await ways('"><b>&x') === JSON.stringify([['Search the index for ""><b>&x"', `/research/?q=${encodeURIComponent('"><b>&x')}`], back]), await ways('"><b>&x'));
  for (const [what, id] of [["a contract address", "0x1111111111111111111111111111111111111111"], ["a whole identifier", "ast_00000000000000000000000000"], ["no identifier", ""]])
    ok(`${vp.name} not found, ${what}: no search that cannot find it, only the way back`, await ways(id) === JSON.stringify([back]), await ways(id));

  // #139: under the Pages SPA fallback a missing fixture answers HTTP 200
  // with the home page. That is not-found, not an outage.
  o = await open(browser, base, vp, "/research/asset/?id=ast_000000000000000000000000zz", (r) =>
    /ast_000000000000000000000000zz/.test(r.request().url()) ? r.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: "<!doctype html><title>Home</title>" }) : r.continue());
  await settled(o.page);
  ok(`${vp.name} unknown id served as HTML 200 (SPA fallback): not found, not unavailable`,
    /Asset not found/.test(await o.page.title()) && !(await o.page.$('#ra-body [data-state="unavailable"]')) && !(await o.page.$(".ra-rating")));
  await o.ctx.close();

  o = await open(browser, base, vp, `/research/asset/?id=${tomb.asset.asset_id}`);
  await settled(o.page);
  ok(`${vp.name} tombstoned: notice with a link to the successor, no rating`,
    /retired/.test(await text(o.page, '[data-banner="tombstoned"]')) && !!(await o.page.$(`[data-banner="tombstoned"] a[href*="${tomb.asset.lifecycle.successor_id}"]`)) && !(await o.page.$(".ra-rating")));
  ok(`${vp.name} tombstoned: its identifier is among the facts, nothing to watch`, (await text(o.page, ".ra-facts")).includes(tomb.asset.asset_id) && !(await o.page.$(".defi-watch")));
  await o.ctx.close();

  o = await open(browser, base, vp, `/research/asset/?id=${ID.AUR}`, (route) => route.fulfill({ status: 503, body: "" }));
  await settled(o.page);
  ok(`${vp.name} unavailable: labelled, no rating or figure invented`, !!(await o.page.$('#ra-body [data-state="unavailable"]')) && !(await o.page.$(".ra-rating")) && !/\$\d/.test(await text(o.page, "#ra-body")));
  await o.ctx.close();

  // N39: network failure, then Try again once the source answers.
  {
    let down = true;
    o = await open(browser, base, vp, `/research/asset/?id=${ID.AUR}`, (route) => down ? route.abort("failed") : route.continue());
    await settled(o.page);
    const retry = o.page.locator('#ra-body a:has-text("Try again")');
    ok(`${vp.name} network failure: unavailable with a Try again link`, (await retry.count()) === 1);
    down = false;
    await retry.focus(); await o.page.keyboard.press("Enter");
    await o.page.waitForSelector(".ra-rating", { timeout: 10000 }).catch(() => {});
    ok(`${vp.name} network failure → Try again: the rating loads`, !!(await o.page.$(".ra-rating")));
    await o.ctx.close();
  }

  let release;
  const gate = new Promise((r) => { release = r; });
  o = await open(browser, base, vp, `/research/asset/?id=${ID.AUR}`, async (route) => { await gate; return route.continue(); });
  await o.page.waitForSelector('#research-asset [data-state="loading"]', { timeout: 5000 });
  ok(`${vp.name} loading: busy with one loading block, no rating yet`, !!(await o.page.$('#ra-body[aria-busy="true"]')) && !(await o.page.$(".ra-rating")) &&
    (await o.page.$$eval('#research-asset [data-state="loading"]', (l) => l.map((e) => !!e.offsetParent))).join() === "true");
  release();
  await settled(o.page);
  ok(`${vp.name} loading → loaded`, !!(await o.page.$(".ra-rating")) && !!(await o.page.$('#ra-banners [data-state="demo"]')) && !(await o.page.$('#ra-banners [data-state="loading"], #ra-banners[aria-busy]')));
  ok(`${vp.name} no horizontal page scroll after load`, await fits(o.page, vp));
  await o.ctx.close();

  // Nothing on screen moves when a slow answer lands, whatever it is (#537).
  for (const [what, query] of [["a rating", `id=${ID.AUR}`], ["an older rating", `id=${ID.AUR}&as_of=2026-11-24`], ["a shared ticker", "symbol=KEL"], ["an asset that is not there", "id=ast_00000000000000000000000000"]]) {
    const { ctx, page } = await H.newPage(browser, base, { width: vp.width, height: vp.height });
    await page.addInitScript(H.recordMoves);
    await ctx.route("**/assets/fixtures/research/**", async (route) => { await new Promise((r) => setTimeout(r, 150)); await route.continue(); });
    await page.goto(`${base}/research/asset/?${query}`);
    await page.waitForFunction(() => { const b = document.getElementById("ra-body"); return b.children.length > 0 && !document.querySelector('#research-asset [aria-busy="true"]'); }, null, { timeout: 15000 });
    const moved = await H.moves(page);
    ok(`${vp.name} ${what} lands: nothing moves`, moved.length === 0, moved);
    await ctx.close();
  }
}

async function touch(browser, base, vp) {
  const phone = H.touchScreen(browser), least = (list, n, count) => list.length >= count && list.every((x) => x >= n);
  let o = await open(phone, base, vp, `/research/asset/?id=${ID.AUR}`);
  await settled(o.page);
  await o.page.waitForSelector('[data-section="peers"] li[data-peer]');
  const sort = await o.page.$$eval(".ra-table thead .dt-sort", (all) => all.filter((e) => e.checkVisibility()).map((e) => Math.round(e.getBoundingClientRect().height)));
  ok(`${vp.name}, touch screen: the tables' sort buttons are 44px high`, least(sort, 44, 4), sort);
  const links = await H.reach(o.page, '.ra-peers li > a:first-child, [data-section="peers"] p > a, .ra-table tbody a');
  ok(`${vp.name}, touch screen: links to a peer, to its definition and to evidence are 24px targets`, least(links, 24, 15), links);
  await o.ctx.close();
  o = await open(phone, base, vp, "/research/asset/?symbol=KEL");
  await settled(o.page);
  const choices = await H.reach(o.page, ".ra-disambig a");
  ok(`${vp.name}, touch screen: each asset behind a shared ticker is a 44px target`, least(choices, 44, 2), choices);
  await o.ctx.close();
}

// Peers section (#219): the published group, a compare link per peer and
// for the group, a "no peer group" state, and a failure that stays local.
async function peers(browser, base, vp) {
  let o = await open(browser, base, vp, `/research/asset/?id=${ID.AUR}`);
  await settled(o.page);
  const sec = '[data-section="peers"]';
  const t = await text(o.page, sec);
  const list = await o.page.$$eval(`${sec} li[data-peer]`, (lis) => lis.map((li) => li.dataset.peer));
  ok(`${vp.name} peers (AUR): group named and defined, ten peers, itself not listed`, /Layer-1 native coins/.test(t) && /Native coin of its own chain/.test(t) && list.length === 10 && !list.includes(ID.AUR), list.length);
  ok(`${vp.name} peers: each compare link names both assets`, /Compare\s+Aurelia with Basalt/.test(await o.page.$eval(`${sec} li[data-peer] .rs-btn`, (a) => a.textContent)));
  const g = await o.page.getAttribute(`${sec} [data-compare="group"]`, "href");
  ok(`${vp.name} peers: group link is this asset plus the first three listed`, g === `/research/compare/?ids=${[ID.AUR, ...list.slice(0, 3)].join("%2C")}`, g);
  ok(`${vp.name} peers: no winner language`, !/\b(winner|best|safest|safer|better)\b/i.test(t));
  ok(`${vp.name} peers: no horizontal page scroll`, await fits(o.page, vp));
  await o.page.click(`${sec} li[data-peer="${list[0]}"] .rs-btn`);
  await o.page.waitForSelector("#rc-table", { timeout: 10000 });
  ok(`${vp.name} peers: compare link opens the two assets side by side`,
    (await o.page.$$eval("#rc-table thead th[data-subject]", (th) => th.map((x) => x.dataset.subject))).join() === [ID.AUR, list[0]].join());
  await o.ctx.close();

  o = await open(browser, base, vp, `/research/asset/?id=${ID.AUR}&as_of=2026-11-24`);
  await settled(o.page);
  ok(`${vp.name} peers (historical): links carry the as-of`, (await o.page.$$eval('[data-section="peers"] a[href*="compare"]', (as) => as.every((a) => a.getAttribute("href").includes("as_of=2026-11-24")))));
  await o.ctx.close();

  o = await open(browser, base, vp, `/research/asset/?id=${ID.CVO}`);
  await settled(o.page);
  ok(`${vp.name} peers (CVO): no peer group, none suggested`, /No peer group is published/.test(await text(o.page, sec)) && !(await o.page.$(`${sec} li[data-peer]`)));
  await o.ctx.close();

  const { ctx, page } = await H.newPage(browser, base, { width: vp.width, height: vp.height });
  await ctx.route("**/assets/fixtures/research/peer-groups.json", (r) => r.fulfill({ status: 503, body: "" }));
  await page.goto(base + `/research/asset/?id=${ID.AUR}`);
  await settled(page);
  ok(`${vp.name} peers unavailable: labelled in its section; rating still shown`, !!(await page.$(`${sec} [data-state="unavailable"]`)) && !!(await page.$(".ra-rating")));
  await ctx.close();
}

(async () => {
  H.requireBuilt("research/asset/index.html");
  const server = await H.serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  try {
    for (const vp of [{ name: "1280px", width: 1280, height: 900 }, { name: "390px", width: 390, height: 844 }, { name: "200% zoom", width: 640, height: 450 }]) {
      console.log(`\n${vp.name}`);
      await rated(browser, base, vp);
      await cases(browser, base, vp);
      await peers(browser, base, vp);
      await touch(browser, base, vp);
      await focus(browser, base, vp);
    }
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${T.passed}/${T.passed + T.failed} passed`);
  process.exit(T.failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
