#!/usr/bin/env node
// Peer comparison (#219) in a real Chromium, at 1280px, 390px and 200% zoom,
// on the demo fixtures. Each #219 state is one case; the verdict shown must
// be the adapter's, so one case edits the served peer groups and expects the
// page to flip.
//
// Not part of `npm test` (needs a built site and a browser). CI runs it in the
// tests.yml site build job. Locally: npm run build && node test/research-compare-a11y.cjs
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");

const T = H.counter();
const ok = T.check;
const FIX = path.join(H.SITE, "assets/fixtures/research");
const rows = ["fungible", "rwa"].flatMap((c) => JSON.parse(fs.readFileSync(path.join(FIX, `rankings-${c}-2026-12-01.json`), "utf8")).rows);
const id = (sym) => rows.find((r) => r.symbol === sym && !/Bridged/.test(r.name)).asset_id;
const ID = Object.fromEntries(["AUR", "HLC", "BSL", "KUSD", "TBL26", "AGN", "TWC", "FLX", "CVO", "ORY", "QLN", "PLD"].map((s) => [s, id(s)]));
const tomb = fs.readdirSync(path.join(FIX, "assets")).map((f) => JSON.parse(fs.readFileSync(path.join(FIX, "assets", f), "utf8"))).find((d) => d.asset.lifecycle.status === "tombstoned");
const ids = (...syms) => syms.map((s) => ID[s] || s).join(",");
const WINNER = /\b(winner|best|safest|safer|better|wins?)\b/i;

async function open(browser, base, vp, url, route) {
  const { ctx, page, errors } = await H.newPage(browser, base, { width: vp.width, height: vp.height });
  if (route) await ctx.route(route.glob, route.handler);
  await page.goto(base + url);
  return { ctx, page, errors };
}
const settled = (page) => page.waitForFunction(() => {
  const b = document.getElementById("rc-body");
  return b && !b.hasAttribute("aria-busy") && !b.querySelector('[data-state="loading"]');
}, null, { timeout: 10000 });
const text = (page, sel) => page.$eval(sel, (el) => el.innerText);
const fits = (page, vp) => page.evaluate((w) => document.documentElement.scrollWidth <= w, vp.width);
const checks = (page) => page.$$eval(".rc-checks li", (lis) => Object.fromEntries(lis.map((li) => [li.dataset.check, li.dataset.ok === "true"])));
const subjects = (page) => page.$$eval("#rc-table thead th[data-subject]", (ths) => ths.map((th) => th.dataset.subject));
const warnings = (page) => page.$$eval("#rc-banners [data-check]", (els) => els.map((e) => e.dataset.check));
const noWinner = async (page) => !WINNER.test(await text(page, "#research-compare"));

async function comparable(browser, base, vp) {
  const { ctx, page, errors } = await open(browser, base, vp, `/research/compare/?ids=${ids("AUR", "HLC")}`);
  await settled(page);
  const c = await checks(page);
  ok(`${vp.name} AUR+HLC: four checks, all passed, no warning`, Object.keys(c).length === 4 && Object.values(c).every(Boolean) && (await warnings(page)).length === 0, c);
  ok(`${vp.name} AUR+HLC: columns in the order asked`, (await subjects(page)).join() === ids("AUR", "HLC"));
  ok(`${vp.name} AUR+HLC: differing rows marked, caption says so`, (await page.$$("#rc-table tr[data-differs]")).length > 0 && /marked “Differs”/.test(await text(page, "#rc-table caption")));
  const sev = await page.$$eval('#rc-table tbody tr', (trs) => trs.find((tr) => /Overall risk severity/.test(tr.querySelector("th").innerText)).innerText);
  ok(`${vp.name} AUR+HLC: severity row shows unit, direction, band text`, /higher = more risk/.test(sev) && /18/.test(sev) && /Low risk/.test(sev), sev);
  ok(`${vp.name} AUR+HLC: demo labelled`, !!(await page.$('#rc-banners [data-state="demo"]')));
  ok(`${vp.name} AUR+HLC: table region is named by its caption, and a Tab stop exactly while it scrolls`, await page.$eval(".rc-wrap", (w) => (w.tabIndex === 0) === (w.scrollWidth > w.clientWidth) && w.getAttribute("aria-labelledby") === w.querySelector("caption").id));
  ok(`${vp.name} AUR+HLC: column headers and row headers scoped`, await page.$$eval("#rc-table th", (ths) => ths.every((th) => th.getAttribute("scope") === "col" || th.getAttribute("scope") === "row")));
  ok(`${vp.name} AUR+HLC: no winner language`, await noWinner(page));
  ok(`${vp.name} AUR+HLC: no horizontal page scroll`, await fits(page, vp));
  const share = await page.getAttribute("[data-share]", "href");
  ok(`${vp.name} share link reproduces the selection and order`, share === `/research/compare/?ids=${encodeURIComponent(ids("AUR", "HLC"))}`, share);

  // Add by keyboard: the picker offers peers first, labelled.
  const groups = await page.$$eval("#rc-pick optgroup", (gs) => gs.map((g) => g.label));
  ok(`${vp.name} picker: peers group first, non-peers labelled as such`, /^Peers in Layer-1 native coins/.test(groups[0]) && /^Not peers of Aurelia/.test(groups[1]), groups);
  ok(`${vp.name} picker: non-peer options say why`, /not a peer: in USD stablecoins/.test(await page.$eval(`#rc-pick option[value="${ID.KUSD}"]`, (o) => o.textContent)));
  await page.focus("#rc-pick");
  await page.selectOption("#rc-pick", ID.ORY);
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await page.waitForFunction((n) => document.querySelectorAll("#rc-table thead th[data-subject]").length === n, 3, { timeout: 5000 });
  ok(`${vp.name} add: appended last, URL updated, focus back on the picker`, (await subjects(page)).join() === ids("AUR", "HLC", "ORY") &&
    page.url().includes(encodeURIComponent(ids("AUR", "HLC", "ORY"))) && (await page.evaluate(() => document.activeElement.id)) === "rc-pick");
  await page.goBack();
  await page.waitForFunction((n) => document.querySelectorAll("#rc-table thead th[data-subject]").length === n, 2, { timeout: 5000 });
  ok(`${vp.name} back: previous selection restored`, (await subjects(page)).join() === ids("AUR", "HLC"));

  // Remove by keyboard.
  await page.focus(`#rc-table [data-remove="${ID.AUR}"]`);
  await page.keyboard.press("Enter");
  await page.waitForFunction((n) => document.querySelectorAll("#rc-table thead th[data-subject]").length === n, 1, { timeout: 5000 });
  ok(`${vp.name} remove: one asset left, asks for another, no checks claimed`,
    (await subjects(page)).join() === ID.HLC && /Add at least one more asset/.test(await text(page, "#rc-body")) && (await page.$$(".rc-checks li")).length === 0 &&
    (await page.evaluate(() => document.activeElement.id)) === "rc-pick");
  ok(`${vp.name} no page errors`, errors.length === 0, errors);
  await ctx.close();
}

async function notLikeForLike(browser, base, vp) {
  const cases = [
    ["AUR+HLC+KUSD (different peer groups)", ids("AUR", "HLC", "KUSD"), "peer_group", /USD stablecoins/],
    ["AUR+BSL (mixed model versions)", ids("AUR", "BSL"), "model_version", /asset-2026\.11-demo/],
    ["TBL26+AGN+TWC (ratings dated apart)", ids("TBL26", "AGN", "TWC"), "as_of_spread", /2026-11-27/],
    ["TBL26+AGN (ranked in different lists)", ids("TBL26", "AGN"), "measure", /different lists/],
    ["AUR+CVO (no peer group)", ids("AUR", "CVO"), "peer_group", /has no peer group/],
  ];
  for (const [name, q, key, detail] of cases) {
    const { ctx, page } = await open(browser, base, vp, `/research/compare/?ids=${q}`);
    await settled(page);
    const c = await checks(page);
    const warn = await page.$(`#rc-banners [data-check="${key}"]`);
    ok(`${vp.name} ${name}: ${key} fails, with a warning naming why`, c[key] === false && warn && detail.test(await warn.innerText()), c);
    ok(`${vp.name} ${name}: values still side by side, nothing marked as differing`,
      (await subjects(page)).length === q.split(",").length && (await page.$$("#rc-table tr[data-differs]")).length === 0 && /not marked/.test(await text(page, "#rc-table caption")));
    ok(`${vp.name} ${name}: no winner language, no page scroll`, (await noWinner(page)) && (await fits(page, vp)));
    await ctx.close();
  }

  // The verdict is the adapter's: put KUSD in AUR's peer group and the page follows.
  const groups = JSON.parse(fs.readFileSync(path.join(FIX, "peer-groups.json"), "utf8"));
  groups.groups.forEach((g) => { g.members = g.members.filter((m) => m !== ID.KUSD); });
  groups.groups[0].members.push(ID.KUSD);
  const { ctx, page } = await open(browser, base, vp, `/research/compare/?ids=${ids("AUR", "HLC", "KUSD")}`,
    { glob: "**/assets/fixtures/research/peer-groups.json", handler: (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(groups) }) });
  await settled(page);
  ok(`${vp.name} flipped peer groups: same selection now passes every check`, Object.values(await checks(page)).every(Boolean) && (await warnings(page)).length === 0);
  await ctx.close();
}

async function edges(browser, base, vp) {
  let o = await open(browser, base, vp, "/research/compare/");
  await settled(o.page);
  ok(`${vp.name} empty: asks for assets, offers the picker, no table`, /Choose two to four assets/.test(await text(o.page, "#rc-body")) &&
    (await o.page.$$("#rc-pick option")).length >= 25 && !(await o.page.$("#rc-table")));
  ok(`${vp.name} empty: no page scroll`, await fits(o.page, vp));
  await o.ctx.close();

  o = await open(browser, base, vp, `/research/compare/?ids=${ids("AUR", "FLX")}`);
  await settled(o.page);
  const col = await o.page.$$eval("#rc-table tbody tr", (trs, i) => trs.map((tr) => tr.children[i].innerText), 2);
  ok(`${vp.name} withheld (FLX): no severity number, labelled with the reason`,
    /Not scored/.test(col[3]) && /Withheld by a reviewer/.test(col[3]) && !/\d+\s*\/100/.test(col[3]), col[3]);
  ok(`${vp.name} withheld (FLX): no dimension values`, (await o.page.$$eval("#rc-table tr[data-dim]", (trs) => trs.map((tr) => tr.children[2].innerText))).every((t) => /No value/.test(t)));
  await o.ctx.close();

  // Stale and partial subjects (#136, #216): labelled in the cell, not only dated.
  const column = (p, label) => p.$$eval("#rc-table tbody tr", (trs, l) => trs.find((tr) => tr.querySelector("th").innerText.includes(l)).children[2].innerText, label);
  o = await open(browser, base, vp, `/research/compare/?ids=${ids("AUR", "TWC")}`);
  await settled(o.page);
  const cap = await o.page.$$eval("#rc-table tbody tr", (trs) => [...trs].map((tr) => tr.children[2].innerText).find((t) => /\$/.test(t)));
  ok(`${vp.name} stale (TWC): the old figure is labelled Stale with its date`, /Stale/.test(cap) && /2026-11-27/.test(cap), cap);
  ok(`${vp.name} stale (TWC): the rating says it is older than the snapshot`, /Older than snapshot/.test(await column(o.page, "Overall risk severity")));
  ok(`${vp.name} stale (TWC): the stale dimension is labelled`, /Stale/.test(await column(o.page, "Custody and control")));
  ok(`${vp.name} stale (TWC): the date check fails and says so`, (await checks(o.page)).as_of_spread === false && (await warnings(o.page)).includes("as_of_spread"));
  await o.ctx.close();

  o = await open(browser, base, vp, `/research/compare/?ids=${ids("AUR", "TBL26")}`);
  await settled(o.page);
  const part = await column(o.page, "Overall risk severity");
  ok(`${vp.name} partial (TBL26): partially assessed with its reason, no severity number`, /Partially assessed/.test(part) && /required dimension/i.test(part) && !/\d+\s*\/100/.test(part), part);
  ok(`${vp.name} partial (TBL26): no horizontal page scroll`, await fits(o.page, vp));
  await o.ctx.close();

  o = await open(browser, base, vp, `/research/compare/?ids=${ids("AUR", "ast_00000000000000000000000000", tomb.asset.asset_id)}`);
  await settled(o.page);
  ok(`${vp.name} not found: listed with a remove button, not tabulated`, !!(await o.page.$('[data-subject-problem="not_found"] [data-remove]')) && (await subjects(o.page)).join() === ID.AUR);
  const succ = await o.page.getAttribute('[data-subject-problem="tombstoned"] a', "href");
  ok(`${vp.name} tombstoned: retired notice links to the comparison with its successor`, succ && succ.includes(tomb.asset.lifecycle.successor_id) && !succ.includes(tomb.asset.asset_id), succ);
  ok(`${vp.name} problem subjects: no checks claimed`, (await o.page.$$(".rc-checks li")).length === 0);
  await o.ctx.close();

  o = await open(browser, base, vp, `/research/compare/?ids=${ids("CVO", "AUR")}`);
  await settled(o.page);
  ok(`${vp.name} no peer group (CVO first): says so, suggests no peers`, /No peer group is published/.test(await text(o.page, "#rc-body")) &&
    (await o.page.$$eval("#rc-pick optgroup", (gs) => gs.map((g) => g.label))).every((l) => /^Not peers/.test(l)));
  await o.ctx.close();

  o = await open(browser, base, vp, `/research/compare/?ids=${ids("AUR", "HLC", "ORY", "QLN", "PLD")}`);
  await settled(o.page);
  ok(`${vp.name} five asked: four shown, trimmed banner names the fifth, URL rewritten`, (await subjects(o.page)).length === 4 &&
    (await text(o.page, '[data-banner="trimmed"]')).includes(ID.PLD) && !o.page.url().includes(ID.PLD));
  ok(`${vp.name} at the limit: picker disabled with the reason`, await o.page.$eval("#rc-pick", (s) => s.disabled) && /At most 4 assets/.test(await text(o.page, "#rc-add")));
  ok(`${vp.name} four columns: no page scroll (table scrolls in its region)`, await fits(o.page, vp));
  await o.ctx.close();

  o = await open(browser, base, vp, `/research/compare/?ids=${ids("AUR", "HLC")}&as_of=2026-11-30`);
  await settled(o.page);
  ok(`${vp.name} historical: banner, caption dated, earlier model shown, link back to latest`,
    /Historical view/.test(await text(o.page, '[data-banner="historical"]')) && /2026-11-30/.test(await text(o.page, "#rc-table caption")) &&
    /asset-2026\.11-demo/.test(await text(o.page, "#rc-table")) && !(await o.page.getAttribute('[data-banner="historical"] a', "href")).includes("as_of"));
  await o.ctx.close();

  o = await open(browser, base, vp, `/research/compare/?ids=${ids("AUR", "HLC")}`, { glob: "**/assets/fixtures/research/assets/*", handler: (r) => r.fulfill({ status: 503, body: "" }) });
  await settled(o.page);
  ok(`${vp.name} unavailable: labelled, no table, no figure invented`, !!(await o.page.$('#rc-body [data-state="unavailable"]')) && !(await o.page.$("#rc-table")) && !/\$\d/.test(await text(o.page, "#rc-body")));
  await o.ctx.close();
  o = await open(browser, base, vp, `/research/compare/?ids=${ids("AUR", "HLC")}`, { glob: "**/assets/fixtures/research/peer-groups.json", handler: (r) => r.fulfill({ status: 503, body: "" }) });
  await settled(o.page);
  ok(`${vp.name} not loaded: said in words, without the technical reason`, /The comparison could not be loaded\./.test(await text(o.page, "#rc-body")) && !/503|peer-groups/.test(await text(o.page, "#rc-body")), await text(o.page, "#rc-body"));
  await o.ctx.close();

  // N39: network failure, then Try again once the source answers.
  {
    let down = true;
    o = await open(browser, base, vp, `/research/compare/?ids=${ids("AUR", "HLC")}`, { glob: "**/assets/fixtures/research/assets/*", handler: (r) => down ? r.abort("failed") : r.continue() });
    await settled(o.page);
    const retry = o.page.locator('#rc-body a:has-text("Try again")');
    ok(`${vp.name} network failure: unavailable with a Try again link`, (await retry.count()) === 1);
    down = false;
    await retry.focus(); await o.page.keyboard.press("Enter");
    await o.page.waitForSelector("#rc-table", { timeout: 10000 }).catch(() => {});
    ok(`${vp.name} network failure → Try again: the comparison loads`, !!(await o.page.$("#rc-table")));
    await o.ctx.close();
  }

  let release;
  const gate = new Promise((r) => { release = r; });
  o = await open(browser, base, vp, `/research/compare/?ids=${ids("AUR", "HLC")}`, { glob: "**/assets/fixtures/research/assets/*", handler: async (r) => { await gate; return r.continue(); } });
  await o.page.waitForSelector('#rc-banners[aria-busy="true"] [data-state="loading"]', { timeout: 5000 });
  ok(`${vp.name} loading: busy with a loading block, no table yet`, !(await o.page.$("#rc-table")) && !!(await o.page.$('#rc-body[aria-busy="true"]:empty')));
  release();
  await settled(o.page);
  ok(`${vp.name} loading → loaded, announced`, !!(await o.page.$("#rc-table")) && await H.heard(o.page, "research-compare", /2 assets compared\. All comparability checks passed\./));
  await o.ctx.close();
}

// On a narrow screen whole assets are shown, never part of a value: as many as
// fit, and after scrolling sideways the next ones, beside the measures.
async function narrow(browser, base) {
  const all = [ID.AUR, ID.BSL, ID.KUSD, ID.FLX];
  for (const [width, fit] of [[390, 2], [320, 1]]) for (const n of [2, 3, 4]) {
    const at = `${width}px, ${n} assets`;
    const { ctx, page } = await open(browser, base, { width, height: 844 }, `/research/compare/?ids=${all.slice(0, n).join(",")}`);
    await settled(page);
    // Every text of a cell that is at least partly on screen lies within the frame
    // and is not covered by the first column.
    const look = () => page.evaluate(() => {
      const w = document.querySelector(".rc-wrap"), b = w.getBoundingClientRect(), pin = w.querySelector("tbody th").getBoundingClientRect().right;
      const cut = [], seen = new Set(), over = [];
      for (const c of w.querySelectorAll("tr > *")) {
        const walk = document.createTreeWalker(c, NodeFilter.SHOW_TEXT), first = c.cellIndex === 0;
        for (let t; (t = walk.nextNode());) {
          if (!t.data.trim() || t.parentElement.closest(".defi-sr-only, details:not([open]) > :not(summary)")) continue;
          const r = document.createRange(); r.selectNodeContents(t);
          for (const x of r.getClientRects()) {
            if (x.right <= pin + 1 && !first || x.left >= b.right - 1) continue; // wholly to the side
            if (x.left < (first ? b.left : pin) - 1 || x.right > b.right + 1) cut.push(t.data.trim().slice(0, 30));
            else if (!first && c.parentNode.rowIndex === 0) seen.add(c.dataset.subject);
          }
        }
        const box = c.getBoundingClientRect(); if ([...c.querySelectorAll("*")].some((e) => e.offsetParent && !e.closest(".defi-sr-only") && e.getBoundingClientRect().right > box.right + 1)) over.push(c.textContent.trim().slice(0, 30));
      }
      return { cut, over, seen: [...seen], more: w.scrollWidth > w.clientWidth, x: Math.round(w.scrollLeft) };
    });
    const seen = new Set(); let s = await look(), stops = 0, whole = true; const cuts = [];
    ok(`${at}: ${Math.min(n, fit)} whole at first`, s.seen.length === Math.min(n, fit), s);
    ok(`${at}: says that there is more to the side exactly when there is`, s.more === (n > fit) && await page.locator(".rc-more").isVisible() === s.more, s);
    await page.focus("#rc-pick");
    for (;;) {
      s.seen.forEach((i) => seen.add(i));
      if (s.cut.length || s.over.length) { whole = false; cuts.push(s); }
      if (stops++ > 6 || seen.size === n) break;
      // By hand and by key alike the frame comes to rest at a whole asset.
      const before = s.x;
      await page.evaluate(() => { const w = document.querySelector(".rc-wrap"); w.scrollBy({ left: 60, behavior: "smooth" }); });
      await page.waitForFunction((x) => { const w = document.querySelector(".rc-wrap"), at = w.scrollLeft; const still = window.__x === at; window.__x = at; return still && at > x + 1; }, before, { polling: 150, timeout: 5000 }).catch(() => {});
      s = await look();
    }
    ok(`${at}: every asset can be brought into view whole, and no value is cut on the way`, whole && seen.size === n, { seen: [...seen], cuts });
    ok(`${at}: the page itself does not scroll sideways`, await fits(page, { width }));
    await ctx.close();
  }
}

// Nothing already on screen moves when the answer lands, however late.
async function still(browser, base) {
  for (const n of [2, 4]) {
    const { ctx, page } = await H.newPage(browser, base, { width: 390, height: 844 });
    await page.addInitScript(H.recordMoves);
    await ctx.route("**/assets/fixtures/research/**", async (r) => { await new Promise((d) => setTimeout(d, 150)); return r.continue(); });
    await page.goto(base + `/research/compare/?ids=${[ID.AUR, ID.BSL, ID.KUSD, ID.FLX].slice(0, n).join(",")}`);
    await settled(page);
    const m = await H.moves(page);
    ok(`390px, ${n} assets, late answers: nothing on the page moves`, m.length === 0, m);
    await ctx.close();
  }
}

(async () => {
  H.requireBuilt("research/compare/index.html");
  const server = await H.serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  try {
    for (const vp of [{ name: "1280px", width: 1280, height: 900 }, { name: "390px", width: 390, height: 844 }, { name: "200% zoom", width: 640, height: 450 }]) {
      console.log(`\n${vp.name}`);
      await comparable(browser, base, vp);
      await notLikeForLike(browser, base, vp);
      await edges(browser, base, vp);
    }
    console.log("\nnarrow screens");
    await narrow(browser, base);
    await still(browser, base);
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${T.passed}/${T.passed + T.failed} passed`);
  process.exit(T.failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
