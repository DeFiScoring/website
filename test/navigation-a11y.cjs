#!/usr/bin/env node
// Navigation map, drill-down contract and subject search (#536) in a real
// Chromium at 1280px and 390px.
//
//   breadcrumb  the shared one on every research route
//   section nav the shared one on every research route: the page it is on is
//               marked, Compare is there only while assets are picked, and its
//               links keep the reader's filters and date
//   trail       date and index filters survive index → asset → rating or
//               comparison → back
//   drill-down  steps from a summary figure to its source, counted by clicking
//               on the asset, portfolio and incident fixtures (docs/navigation-map.md)
//   search      keyboard only, both layouts, every state in the issue
//
// Needs a build with the research entry points on, like research-journey-a11y:
//   printf 'research_entry: true\n' > /tmp/flag-on.yml
//   SITE_OUT=/tmp/site-on SITE_CONFIG=_config.yml,/tmp/flag-on.yml node scripts/build-site.mjs
//   SITE_DIR=/tmp/site-on node test/navigation-a11y.cjs
// CI runs it on the rehearsal copy. On a default build it exits 2.
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");
const { touch, smallTargets } = require("./lib/rendered-text.cjs");

H.requireBuilt("research/index.html");
if (!H.researchEntryOn()) { console.error("This build has research_entry off. Build with the flag on (see the header of this file)."); process.exit(2); }
const T = H.counter(), ok = T.check;
const VPS = [{ name: "1280px", width: 1280, height: 900 }, { name: "390px", width: 390, height: 844 }];
require(path.join(H.SITE, "assets/js/subject-search-demo-data.js"));
const DIR = globalThis.DefiSearchDirectory;
const byName = (n) => DIR.subjects.find((s) => s.name === n);
const AUR = byName("Aurelia"), KEL = byName("Kelvin Bridged AUR"), OLD = DIR.subjects.find((s) => s.tombstone);
const ISSUER = DIR.issuers[0];
const STEPS = 3; // the recorded baseline, docs/navigation-map.md

const ROUTES = ["/research/", "/research/asset/", "/research/compare/", "/research/dependencies/", "/research/rating/", "/research/changelog/", "/research/watchlists/", "/research/views/",
  "/research/portfolio/", "/research/portfolio/import/", "/research/alerts/rule/", "/research/review/incident/", "/research/review/report/", "/research/review/verify/"];
const crumb = '[data-rs-crumbs] [data-crumb="index"]';
const query = (page) => page.evaluate(() => location.pathname + location.search);
const params = (page) => page.evaluate(() => Object.fromEntries(new URLSearchParams(location.search)));

async function crumbs(browser, base, vp) {
  const { ctx, page, errors } = await H.newPage(browser, base, vp);
  for (const r of ROUTES) {
    await page.goto(base + r);
    const c = await page.$$eval('nav[aria-label="Breadcrumb"]', (ns) => ns.map((n) => ({ cur: n.querySelectorAll('[aria-current="page"]').length, last: n.lastElementChild.getAttribute("aria-current"),
      links: [...n.querySelectorAll("a")].map((a) => a.getAttribute("href")) })));
    ok(`${vp.name}: ${r} has one breadcrumb, ending on this page`, c.length === 1 && c[0].cur === 1 && c[0].last === "page" && c[0].links[0] === "/" && (r === "/research/" ? c[0].links.length === 1 : c[0].links[1] === "/research/"), c);
    ok(`${vp.name}: ${r} does not scroll sideways`, (await H.horizontalOverflow(page)) <= 0, await H.horizontalOverflow(page));
  }
  await page.goto(base + "/research/alerts/rule/?subject_type=portfolio&subject_id=prt_a1");
  ok(`${vp.name}: an alert set from a portfolio leads back to that portfolio`, (await page.getAttribute('[data-crumb="parent"]', "href")) === "/research/portfolio/?id=prt_a1");
  ok(`${vp.name}: breadcrumb pages: no script error`, !errors.length, errors);
  await ctx.close();
}

// The section nav as a reader sees it: [text, path or null, marked as this page] per visible item.
const NAV = 'nav[aria-label="Research pages"]';
const section = (page) => page.$$eval(NAV + " > *", (l) => l.filter((e) => e.getClientRects().length).map((e) => [e.textContent.trim(), e.getAttribute("href"), e.getAttribute("aria-current") === "page"]));
const names = (items) => items.map(([t]) => t).join();
const pick = async (page, i, on = true) => page.locator("#rs-table input[data-compare]").nth(i).setChecked(on);
async function sectionNav(browser, base, vp) {
  const { ctx, page, errors } = await H.newPage(browser, base, vp);
  const HERE = { "/research/": "Asset index", "/research/changelog/": "Changelog", "/research/compare/": "Compare" };
  const AT = "2026-11-24", LATER = "2026-12-01", TWO = "Asset index,Changelog";
  for (const r of ROUTES) {
    await page.goto(base + r);
    const items = await section(page), current = items.filter(([, , cur]) => cur);
    ok(`${vp.name}: ${r} has one section nav, ${HERE[r] ? "with this page marked and not a link" : "with nothing marked"}, and no comparison to open`,
      (await page.$$(NAV)).length === 1 && names(items) === (HERE[r] === "Compare" ? TWO + ",Compare" : TWO) &&
      (HERE[r] ? current.length === 1 && current[0][0] === HERE[r] && current[0][1] === null : !current.length) && items.every(([, href, cur]) => cur || href.startsWith("/research/")), items);
  }

  await page.goto(`${base}/research/?as_of=${AT}&class=native`);
  await page.waitForSelector("#rs-table input[data-compare]");
  const ids = await page.$$eval("#rs-table input[data-compare]", (l) => l.map((b) => b.dataset.compare));
  const compareTo = (n, at) => `/research/compare/?ids=${ids.slice(0, n).join("%2C")}${at ? "&as_of=" + at : ""}`;
  await pick(page, 0);
  ok(`${vp.name}: one asset picked: nothing to compare yet`, names(await section(page)) === TWO, await section(page));
  await pick(page, 1);
  ok(`${vp.name}: two assets picked: Compare opens them at the date of the index, like the tray`, JSON.stringify((await section(page))[2]) === JSON.stringify(["Compare (2) assets", compareTo(2, AT), false]) &&
    (await page.getAttribute(".rs-tray-go", "href")) === compareTo(2, AT), await section(page));
  await pick(page, 1, false);
  ok(`${vp.name}: a pick taken back: the link goes too`, names(await section(page)) === TWO, await section(page));
  await pick(page, 1);
  if (await page.isHidden("#rs-asof")) await page.click("#rs-fold"); // on a phone the index may keep its filters behind a button
  await page.selectOption("#rs-asof", ""); // the most recent snapshot carries no date
  await page.waitForFunction(() => !location.search.includes("as_of="));
  const latest = (await section(page))[2];
  await page.goBack();
  await page.waitForFunction((d) => location.search.includes("as_of=" + d), AT);
  const back = (await section(page))[2];
  ok(`${vp.name}: Compare follows a changed date, and Back`, !!latest && !!back && latest[1] === compareTo(2) && back[1] === compareTo(2, AT), { latest, back });

  await page.click(NAV + ' a[href="/research/changelog/"]');
  await page.waitForSelector(".rl-list > li");
  let items = await section(page);
  ok(`${vp.name}: the changelog keeps the selection, and the way back is the breadcrumb's`, names(items) === TWO + ",Compare (2) assets" && items[2][1] === compareTo(2, AT) &&
    /as_of=2026-11-24/.test(items[0][1]) && /class=native/.test(items[0][1]) && /compare=/.test(items[0][1]), items);
  await page.focus(crumb);
  ok(`${vp.name}: both links to the index open the same view`, (await page.getAttribute(crumb, "href")) === items[0][1], await page.getAttribute(crumb, "href"));
  await page.goto(`${base}/research/asset/?id=${AUR.id}&as_of=${LATER}`);
  await page.waitForSelector("#ra-body:not([aria-busy])");
  items = await section(page);
  ok(`${vp.name}: on a dated asset page, both links open at the date of that page`, items.length === 3 && items[2][1] === compareTo(2, LATER) && /as_of=2026-12-01/.test(items[0][1]) && /class=native/.test(items[0][1]), items);
  await page.focus(NAV + " a");
  await page.keyboard.press("Tab"); await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await page.waitForSelector("#rc-table thead a");
  items = await section(page);
  ok(`${vp.name}: by keyboard, Compare opens the picked assets and becomes the marked page`, (await query(page)) === compareTo(2, LATER) && JSON.stringify(items[2]) === JSON.stringify(["Compare", null, true]), { q: await query(page), items });
  await page.click(NAV + " a");
  await page.waitForSelector("#rs-table input[data-compare]");
  ok(`${vp.name}: Asset index brings back the filters and the picks`, (await params(page)).class === "native" && (await page.$$("#rs-table input[data-compare]:checked")).length === 2, await query(page));

  await pick(page, 2); await pick(page, 3);
  await page.setViewportSize({ width: 320, height: 700 });
  const row = await page.$$eval(NAV + " > *", (l) => l.map((e) => { const b = e.getBoundingClientRect(); return [Math.round(b.top), b.right <= innerWidth]; }));
  ok(`${vp.name}: four assets picked: the row stays on one line at 320px`, names(await section(page)) === TWO + ",Compare (4) assets" && row.every(([top, fits]) => top === row[0][0] && fits) && (await H.horizontalOverflow(page)) <= 0, { row, items: await section(page) });
  ok(`${vp.name}: section nav: no script error`, !errors.length, errors);
  await ctx.close();

  if (vp.width < 500) {
    const t = await H.newPage(touch(browser), base, vp);
    await t.page.goto(`${base}/research/changelog/`);
    const small = await smallTargets(t.page, NAV + " a");
    ok(`${vp.name} touch screen: section nav links are at least 44px high`, !small.length, small);
    await t.ctx.close();
  }
  const plain = await browser.newContext({ viewport: vp, javaScriptEnabled: false }), still = await plain.newPage();
  await plain.route("**/*", (r) => (new URL(r.request().url()).origin === base ? r.continue() : r.abort())); // as in H.newPage: nothing outside this server
  await still.goto(`${base}/research/asset/`);
  const links = await still.locator(NAV + " a:visible").evaluateAll((l) => l.map((a) => a.getAttribute("href")));
  ok(`${vp.name}: without JavaScript the section nav still links to the index and the changelog`, links.join() === "/research/,/research/changelog/", links);
  await plain.close();
}

async function trail(browser, base, vp) {
  const { ctx, page, errors } = await H.newPage(browser, base, vp);
  const AT = "2026-11-24";
  await page.goto(`${base}/research/?as_of=${AT}&class=native&sort=-name`);
  await page.click("#rs-table tbody tr th a");
  await page.waitForSelector("#ra-evidence-table, #ra-body [data-state]");
  ok(`${vp.name}: index → asset keeps the date`, (await params(page)).as_of === AT, await query(page));
  const assetUrl = await query(page);
  await page.click(crumb);
  await page.waitForSelector("#rs-table");
  let p = await params(page);
  ok(`${vp.name}: asset → index brings back the date and every filter`, p.as_of === AT && p.class === "native" && p.sort === "-name", p);

  await page.goto(base + assetUrl);
  await page.click("#ra-body a.defi-cite__link");
  await page.waitForFunction(() => !!document.querySelector("[data-rs-crumbs][data-as-of]"));
  ok(`${vp.name}: asset → rating opens the record of that date`, (await page.getAttribute("[data-rs-crumbs]", "data-as-of")) === AT, await query(page));
  await page.click("[data-detail]");
  await page.waitForSelector("#ra-evidence-table, #ra-body [data-state]");
  ok(`${vp.name}: rating → asset keeps the date`, (await params(page)).as_of === AT, await query(page));
  await page.goBack();
  await page.waitForFunction(() => !!document.querySelector("[data-rs-crumbs][data-as-of]"));
  await page.click(crumb);
  await page.waitForSelector("#rs-table");
  p = await params(page);
  ok(`${vp.name}: rating → index brings back the date and every filter`, p.as_of === AT && p.class === "native" && p.sort === "-name", p);

  await page.goto(base + assetUrl);
  await page.click('[data-compare="self"], [data-compare="group"]');
  await page.waitForSelector("#rc-table thead a");
  ok(`${vp.name}: asset → comparison keeps the date`, (await params(page)).as_of === AT, await query(page));
  await page.click("#rc-table thead a");
  await page.waitForSelector("#ra-body:not([aria-busy])");
  ok(`${vp.name}: comparison → asset keeps the date`, (await params(page)).as_of === AT, await query(page));

  // The date is changed on the asset page itself, without a reload.
  await page.goto(`${base}/research/asset/?id=${AUR.id}&as_of=${AT}`);
  await page.waitForSelector("#ra-asof");
  await page.selectOption("#ra-asof", "2026-12-01");
  await page.waitForFunction(() => location.search.includes("as_of=2026-12-01"));
  await page.focus(crumb);
  ok(`${vp.name}: a date changed on the page reaches the breadcrumb`, /as_of=2026-12-01/.test(await page.getAttribute(crumb, "href")), await page.getAttribute(crumb, "href"));
  await page.goto(`${base}/research/asset/?id=${KEL.id}&as_of=2026-12-01`);
  await page.waitForSelector(".ra-facts a");
  ok(`${vp.name}: asset → the asset it wraps keeps the date`, /as_of=2026-12-01/.test(await page.getAttribute(".ra-facts a", "href")));

  await page.evaluate(() => sessionStorage.clear());
  await page.goto(`${base}/research/asset/?id=${AUR.id}`);
  ok(`${vp.name}: on a deep link with nothing remembered, the breadcrumb opens the plain index`, (await page.getAttribute(crumb, "href")) === "/research/");
  await page.goto(`${base}/research/portfolio/?id=prt_private1`);
  ok(`${vp.name}: personal pages leave nothing in the remembered view`, (await page.evaluate(() => JSON.stringify(sessionStorage))).indexOf("prt_") < 0);
  ok(`${vp.name}: trail: no script error`, !errors.length, errors);
  await ctx.close();
}

// Follow the contract from the asset page on: a dimension's evidence link, then
// the evidence item's source. Returns the steps taken.
async function evidenceToSource(page) {
  await page.waitForSelector('#ra-body:not([aria-busy]) a.rs-id[href^="#"]');
  const id = (await page.getAttribute('#ra-body a.rs-id[href^="#"]', "href")).slice(1);
  await page.click(`#ra-body a.rs-id[href="#${id}"]`);
  const there = await page.waitForFunction((x) => location.hash === "#" + x && !!document.getElementById(x), id, { timeout: 5000 }).then(() => true, () => false);
  const src = await page.evaluate((x) => { const row = document.getElementById(x).closest("tr") || document.getElementById(x); const a = [...row.querySelectorAll("a")].find((n) => /source notes/i.test(n.textContent)); return a ? a.getAttribute("href") : null; }, id);
  return { there, src };
}
async function drill(browser, base, vp) {
  {
    const { ctx, page } = await H.newPage(browser, base, vp);
    await page.goto(`${base}/research/?as_of=2026-12-01`);
    await page.click(`#rs-table tr[data-asset="${AUR.id}"] th a`);
    const e = await evidenceToSource(page);
    ok(`${vp.name}: asset fixture: rated figure → asset → evidence item → source in ${STEPS} steps`, e.there && !!e.src && (await params(page)).as_of === "2026-12-01", e);
    await ctx.close();
  }
  {
    const G = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures/portfolio-analysis/peg-loss.golden.json"), "utf8").replaceAll("ast_stab1", AUR.id));
    G.inputs.as_of = "2026-12-01T00:00:00Z";
    const { ctx, page } = await H.newPage(browser, base, { ...vp, api: (u, route) => (/\/analysis$/.test(u.pathname) ? route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(G) })
      : route.fulfill({ status: 404, contentType: "application/json", body: "{}" })) });
    await page.goto(`${base}/research/portfolio/?id=${G.inputs.portfolio_id}`);
    await page.click('[data-dimension="underlying"] [data-asset-link]');
    const e = await evidenceToSource(page);
    ok(`${vp.name}: portfolio fixture: concentration figure → asset → evidence item → source in ${STEPS} steps, at the portfolio's date`, e.there && !!e.src && (await params(page)).as_of === "2026-12-01", { e, q: await query(page) });
    await page.goto(`${base}/research/portfolio/?id=${G.inputs.portfolio_id}`);
    await page.click("#pf-import a");
    ok(`${vp.name}: a portfolio leads to its own import page`, (await query(page)) === `/research/portfolio/import/?id=${G.inputs.portfolio_id}`, await query(page));
    await ctx.close();
  }
  {
    const inc = JSON.parse(JSON.stringify(JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures/reviewer-api/payloads.golden.json"), "utf8")).incident_dispositioned.body.incident).replaceAll("ast_stab1", AUR.id));
    const { ctx, page } = await H.newPage(browser, base, { ...vp, api: (u, route) => (u.pathname === `/api/v1/review/incidents/${inc.id}` ? route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ incident: inc }) })
      : route.fulfill({ status: 404, contentType: "application/json", body: '{"error":"stubbed"}' })) });
    await page.goto(`${base}/research/review/incident/?id=${inc.id}`);
    await page.click("[data-subject]");
    const e = await evidenceToSource(page);
    ok(`${vp.name}: incident fixture: subject → evidence item → source in ${STEPS} steps, at the date it opened`, e.there && !!e.src && (await params(page)).as_of === new Date(inc.opened_at).toISOString().slice(0, 10), { e, q: await query(page) });
    await ctx.close();
  }
}

async function search(browser, base, vp) {
  for (const [layout, url] of [["default layout", "/pricing/"], ["dashboard layout", "/dashboard/"]]) {
    const { ctx, page, errors } = await H.newPage(browser, base, vp);
    // The dashboard's first-visit dialog is not under test here.
    await ctx.addInitScript(() => { localStorage.setItem("defi_onboarding_state", JSON.stringify({ status: "skipped" })); });
    const requests = [];
    page.on("request", (r) => requests.push(new URL(r.url()).pathname));
    await page.goto(base + url);
    const at = `${vp.name}, ${layout}`;
    ok(`${at}: the search client is not loaded before a search`, !requests.some((r) => /api-client|subject-search-demo/.test(r)));
    const status = () => page.textContent("[data-ss-status]");
    const go = async (text) => {
      await page.focus("#ss-q");
      await page.fill("#ss-q", text);
      await page.keyboard.press("Enter");
      await page.waitForFunction(() => { const f = document.querySelector("[data-subject-search]"); return !["idle", "loading"].includes(f.dataset.state) && !f.hasAttribute("aria-busy"); });
      return page.evaluate(() => ({ state: document.querySelector("[data-subject-search]").dataset.state, path: location.pathname, focus: document.activeElement.id,
        items: [...document.querySelectorAll("[data-ss-results] > li")].map((l) => ({ id: l.dataset.id, type: l.querySelector(".ss-type").textContent, shown: l.querySelector(".ss-id").textContent, href: (l.querySelector("a") || { getAttribute() { return null; } }).getAttribute("href"), rating: (l.querySelector(".ss-rating") || { innerText: null }).innerText })) }));
    };
    const look = await page.evaluate(() => {
      const box = (s) => document.querySelector(s).getBoundingClientRect(), seen = (s) => box(s).width > 2;
      return { height: box(".ss").height, row: box("#ss-q").top === box(".ss button").top, field: box("#ss-q").height, button: box(".ss button").height, label: seen(".ss label"), hint: seen("#ss-hint"),
        placeholder: getComputedStyle(document.querySelector("#ss-q"), "::placeholder").color !== "rgba(0, 0, 0, 0)", names: [document.querySelector("#ss-q").labels[0].textContent, document.querySelector("#ss-hint").textContent] };
    });
    ok(`${at}: ${vp.width <= 600 ? "the bar is one row, its label in the field, 44px targets" : "the label and the hint are in view"}`, look.row && (vp.width <= 600 ? look.height <= 64 && look.field >= 44 && look.button >= 44 && !look.label && !look.hint && look.placeholder : look.label && look.hint && !look.placeholder), look);
    ok(`${at}: the field keeps its name and its hint for a screen reader`, look.names[0] === "Find an asset, issuer or address" && /contract or wallet address/.test(look.names[1]) && (await page.getAttribute("#ss-q", "aria-describedby")) === "ss-hint");
    let r = await go("");
    ok(`${at}: empty query asks for text and stays put`, r.state === "empty" && /Type a name/.test(await status()) && r.path === url, r);
    r = await go("KEL");
    ok(`${at}: a shared ticker lists both holders, says so, and opens neither`, r.path === url && r.focus === "ss-q" && /2 assets use the ticker KEL\. Choose/.test(await status()) && r.items.length >= 2, { r, s: await status() });
    ok(`${at}: every result shows its type and identifier`, r.items.every((i) => i.type && i.shown === i.id));
    ok(`${at}: each asset shows its severity and band, or that it has none`, r.items.length >= 2 && r.items.every((i) => /^\d+\/100 risk severity · (Low|Moderate|Elevated|High|Severe) risk · as of 2026-\d\d-\d\d$/.test(i.rating)), r.items);
    ok(`${at}: demo data is named as demo data`, /^Demo data: invented assets and figures\. /.test(await status()));
    const before = r.items.map((i) => i.id).join(), entries = await page.evaluate(() => history.length);
    ok(`${at}: the search is in the address`, (await params(page)).find === "KEL", await query(page));
    await page.reload();
    await page.waitForSelector("[data-ss-results] a");
    ok(`${at}: a reload shows the same results, without moving focus`, (await page.$$eval("[data-ss-results] > li", (l) => l.map((x) => x.dataset.id).join())) === before && (await page.inputValue("#ss-q")) === "KEL" &&
      (await page.evaluate(() => document.activeElement === document.body && history.length)) === entries, await query(page));
    await page.focus("#ss-q");
    ok(`${at}: results fit the screen`, (await H.horizontalOverflow(page)) <= 0);
    await page.keyboard.press("ArrowDown");
    const f1 = await page.evaluate(() => document.activeElement.getAttribute("href"));
    await page.keyboard.press("ArrowDown"); await page.keyboard.press("ArrowUp");
    ok(`${at}: arrow keys reach the results and come back`, f1 === r.items[0].href && (await page.evaluate(() => document.activeElement.getAttribute("href"))) === f1, f1);
    await page.keyboard.press("Escape");
    ok(`${at}: Escape clears the results and returns to the field`, (await page.evaluate(() => document.activeElement.id)) === "ss-q" && !(await page.isVisible("[data-ss-results]")) && (await status()) === "");
    ok(`${at}: …and takes the search out of the address`, !("find" in (await params(page))), await query(page));
    r = await go("Fluxion");
    ok(`${at}: a withheld asset is not scored, with no number`, r.items.length === 1 && r.items[0].rating === "Not scored · as of 2026-12-01", r);
    r = await go("Aurelia");
    ok(`${at}: one match is announced, not opened`, r.path === url && r.items.length === 1 && /1 match\./.test(await status()), r);
    r = await go(OLD.id);
    ok(`${at}: a retired asset shows its successor as a link`, r.items.length === 1 && (await page.$eval("[data-retired] a", (a) => a.getAttribute("href"))).includes(OLD.tombstone.successor), r);
    r = await go("ast_" + "0".repeat(26));
    ok(`${at}: an unresolvable identifier is "nothing matches"`, r.state === "none" && /Nothing in the directory matches/.test(await status()), r);
    r = await go("0x" + "ab".repeat(20));
    ok(`${at}: an address no asset uses is offered as a wallet`, r.items.length === 1 && r.items[0].type === "Wallet reference" && r.items[0].href.startsWith("/dashboard/score/?wallet=0x"), r);
    r = await go(ISSUER.name.toUpperCase());
    ok(`${at}: an issuer is found by its name, with its asset`, r.items.length === 1 + ISSUER.assets.length && r.items[0].id === ISSUER.id && r.items[0].type === "Issuer or custodian" && r.items[0].href === null, r);
    r = await go("Aurelia");
    await page.keyboard.press("Tab"); await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await page.waitForURL(/\/research\/asset\//);
    ok(`${at}: Tab and Enter open the chosen result`, (await query(page)) === `/research/asset/?id=${AUR.id}`, await query(page));
    await page.goBack();
    await page.waitForSelector("[data-ss-results] a");
    ok(`${at}: Back from a result shows the results again`, new URL(page.url()).pathname === url && (await page.$$eval("[data-ss-results] > li", (l) => l.map((x) => x.dataset.id).join())) === AUR.id, await query(page));
    ok(`${at}: no script error`, !errors.length, errors);
    await ctx.close();
  }
  {
    const { ctx, page } = await H.newPage(browser, base, vp);
    let release; const gate = new Promise((res) => { release = res; });
    await ctx.route("**/subject-search-demo-data.js", async (route) => { await gate; await route.fulfill({ status: 503, body: "{}" }); });
    await page.goto(base + "/pricing/");
    await page.fill("#ss-q", "KEL"); await page.press("#ss-q", "Enter");
    ok(`${vp.name}: loading is announced`, (await page.textContent("[data-ss-status]")) === "Searching…" && (await page.getAttribute("[data-subject-search]", "aria-busy")) === "true");
    release();
    await page.waitForSelector('[data-subject-search][data-state="unavailable"]');
    ok(`${vp.name}: a failed search is not "not found"`, /could not be searched\. This does not mean the subject is missing/.test(await page.textContent("[data-ss-status]")));
    await page.goto(`${base}/research/asset/?id=${AUR.id}&as_of=2026-11-24`);
    await ctx.unroute("**/subject-search-demo-data.js");
    await page.fill("#ss-q", "Aurelia"); await page.press("#ss-q", "Enter");
    await page.waitForSelector("[data-ss-results] a");
    ok(`${vp.name}: from a dated page, a result opens at that date`, (await page.getAttribute("[data-ss-results] a", "href")).endsWith("as_of=2026-11-24"));
    ok(`${vp.name}: …and shows the rating of that date`, (await page.innerText(".ss-rating")) === "21/100 risk severity · Moderate risk · as of 2026-11-24", await page.innerText(".ss-rating"));
    await page.waitForSelector('#ra-body:not([aria-busy]) [data-type] a');
    ok(`${vp.name}: the page's own links do not carry the search along`, (await params(page)).find === "Aurelia" && (await page.$$eval("#ra-body a[href]", (as) => as.length > 10 && as.every((a) => !/[?&]find=/.test(a.getAttribute("href"))))));
    await page.goto(`${base}/research/`);
    await page.waitForSelector("#rs-table");
    ok(`${vp.name}: the index has one search field, its own`, (await page.$$eval('input[type="search"]', (i) => i.map((x) => x.id).join())) === "rs-q" && !(await page.$("[data-subject-search]")));
    await ctx.close();
  }
  {
    const ctx = await browser.newContext({ viewport: vp, javaScriptEnabled: false }), outside = [];
    await ctx.route("**/*", (r) => (new URL(r.request().url()).origin === base ? r.continue() : r.abort())); // as in H.newPage: nothing outside this server
    const page = await ctx.newPage();
    page.on("response", (r) => { if (new URL(r.url()).origin !== base) outside.push(r.url()); });
    await page.goto(base + "/pricing/");
    await page.fill("#ss-q", "Aurelia"); await page.press("#ss-q", "Enter");
    await page.waitForURL(/\/research\//);
    ok(`${vp.name}: without JavaScript the field opens the index with the text as its filter`, (await page.url()) === `${base}/research/?q=Aurelia`, page.url());
    ok(`${vp.name}: without JavaScript nothing outside this server answered`, outside.length === 0, outside);
    await ctx.close();
  }
}

async function sidebar(browser, base, vp) {
  const { ctx, page } = await H.newPage(browser, base, vp);
  await page.goto(base + "/dashboard/");
  const links = await page.$$eval('.defi-sidebar a[href^="/research/"]', (as) => as.map((a) => a.getAttribute("href")));
  ok(`${vp.name}: the Research group lists the screens that open without a subject`, links.join() === "/research/,/research/changelog/,/research/watchlists/,/research/views/,/research/review/verify/", links);
  await ctx.close();
}

(async () => {
  const server = await H.serve(), base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  H.runIdentity(browser);
  try {
    await Promise.all(VPS.map(async (vp) => {
      for (const part of [crumbs, sectionNav, trail, drill, search, sidebar]) {
        try { await part(browser, base, vp); } catch (e) { ok(`${vp.name}: ${part.name} ran to the end`, false, String(e && e.message).slice(0, 400)); }
      }
    }));
  } finally { await browser.close(); server.close(); }
  console.log(`\n${T.passed}/${T.passed + T.failed} passed`);
  process.exit(T.failed ? 1 : 0);
})();
