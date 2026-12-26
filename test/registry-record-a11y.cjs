#!/usr/bin/env node
// Registry record panel on /research/asset/ in a real Chromium at 1280px,
// 390px and 200% zoom. The Read API v1 is stubbed with real recorded handler
// responses (test/fixtures/read-api/recorded.json).
//
// Off by default: no window.DEFI_REGISTRY_LIVE → no /api/v1/assets call, and
// the panel is hidden and empty, on every state of the page (a rated asset, an
// asset not found, a ticker with several matches, no id). Live: populated
// record with capitalisation, licence-withheld fields, tombstone with successor
// link that keeps as_of, not found, registry 503 (not an empty record),
// capitalisation 503 next to a record, none-yet. The rating above is unaffected in every
// case. Keyboard reaches the provenance disclosure; no horizontal overflow.
//
// Not part of `npm test` (needs _site/ and a browser). Locally:
// npm run build && node test/registry-record-a11y.cjs
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");
const { lowContrast } = require("./lib/rendered-text.cjs");

H.requireBuilt("research/asset/index.html");
const T = H.counter();
const ok = T.check;
const R = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures/read-api/recorded.json"), "utf8")).responses;
const man = JSON.parse(fs.readFileSync(path.join(H.SITE, "assets/fixtures/research/index.json"), "utf8"));
const VIEWPORTS = [
  { name: "1280px", width: 1280, height: 900 },
  { name: "390px", width: 390, height: 844 },
  { name: "200% zoom", width: 640, height: 450 },
];

const rowsOf = (c) => JSON.parse(fs.readFileSync(path.join(H.SITE, "assets/fixtures/research", "rankings-" + c.id + "-" + c.snapshots[0] + ".json"), "utf8")).rows;
// A research fixture asset id, so the rating above renders.
function firstAssetId() { return rowsOf(man.cohorts[0])[0].asset_id; }
// A ticker that more than one asset has: the page then asks which one is meant.
function sharedSymbol() {
  const n = {};
  for (const r of man.cohorts.flatMap(rowsOf)) (n[r.symbol] ||= new Set()).add(r.asset_id);
  return Object.keys(n).find((s) => n[s].size > 1) || null;
}
let AID, SYM;
try { AID = firstAssetId(); SYM = sharedSymbol(); } catch (e) { AID = null; }

function stub(rec, cap) {
  const st = { calls: [] };
  st.api = async (u, route) => {
    st.calls.push(u.pathname + u.search);
    const send = (r) => route.fulfill({ status: r.status, contentType: "application/json", body: JSON.stringify(r.body) });
    if (/^\/api\/v1\/assets\/[^/]+\/capitalization$/.test(u.pathname)) return cap ? send(cap) : route.fulfill({ status: 404, body: "{}" });
    if (/^\/api\/v1\/assets\/[^/]+$/.test(u.pathname)) return rec ? send(rec) : route.fulfill({ status: 404, body: "{}" });
    return route.fulfill({ status: 404, contentType: "application/json", body: '{"error":"stubbed"}' });
  };
  return st;
}
// The panel shows a record only while it is visible; a hidden one is done at once.
const settled = (page) => page.waitForFunction(() => {
  const p = document.getElementById("rg-panel"), b = document.getElementById("rg-body"), r = document.getElementById("ra-body");
  return p && b && (p.hidden || b.children.length > 0) && !b.hasAttribute("aria-busy") && r && !r.hasAttribute("aria-busy") && r.children.length > 0 && !r.querySelector('[data-state="loading"]');
}, null, { timeout: 10000 });

async function open(browser, base, vp, st, { live = true, asOf = "", query = null } = {}) {
  const { ctx, page, errors } = await H.newPage(browser, base, { width: vp.width, height: vp.height, api: st.api });
  if (live) await page.addInitScript(() => { window.DEFI_REGISTRY_LIVE = true; });
  await page.goto(`${base}/research/asset/${query != null ? query : `?id=${AID}${asOf ? "&as_of=" + asOf : ""}`}`);
  await settled(page);
  return { ctx, page, errors };
}
// Nothing of the panel is on screen or in the accessibility tree, and nothing was written into it.
const absent = (page) => page.evaluate(() => {
  const p = document.getElementById("rg-panel"), b = document.getElementById("rg-body");
  return p.hidden && !p.getClientRects().length && b.innerHTML.trim() === "" && !/registry/i.test(document.querySelector("main").innerText);
});
const registryCalls = (st) => st.calls.filter((c) => c.startsWith("/api/v1/assets"));
const txt = (page) => page.textContent("#rg-body");

async function run(browser, base, vp) {
  // Off by default.
  let st = stub(R.record_populated, R.cap_populated);
  let { ctx, page, errors } = await open(browser, base, vp, st, { live: false });
  ok(`${vp.name} off by default: panel hidden and empty, no registry call`, (await absent(page)) && !registryCalls(st).length, [await page.$eval("#rg-panel", (p) => p.outerHTML), st.calls]);
  ok(`${vp.name} off by default: rating still renders`, !!(await page.$("#ra-body .ra-cite")));
  await ctx.close();
  for (const [name, query] of [["asset not found", "?id=ast_00000000000000000000000000"], ["ticker with several matches", "?symbol=" + SYM], ["no id", ""]]) {
    st = stub(R.record_populated, R.cap_populated);
    ({ ctx, page } = await open(browser, base, vp, st, { live: false, query }));
    ok(`${vp.name} off by default, ${name}: panel hidden and empty, no registry call`, (await absent(page)) && !(await page.$("#ra-body .ra-cite")) && !registryCalls(st).length, [await page.textContent("#ra-title"), st.calls]);
    await ctx.close();
  }

  // Live, but the page names no asset: there is no record to look up.
  st = stub(R.record_populated, R.cap_populated);
  ({ ctx, page } = await open(browser, base, vp, st, { query: "?symbol=" + SYM }));
  ok(`${vp.name} live, ticker with several matches: panel hidden, no registry call`, (await absent(page)) && !registryCalls(st).length, st.calls);
  await ctx.close();

  // Populated record and capitalisation.
  st = stub(R.record_populated, R.cap_populated);
  ({ ctx, page, errors } = await open(browser, base, vp, st));
  const t = await txt(page);
  ok(`${vp.name} live: no page errors`, !errors.length, errors);
  ok(`${vp.name} live: record facts, inclusion and cap shown`, /XYZ/.test(t) && /Inclusion: Included/.test(t) && /\$1,000\.00/.test(t) && /rank 2/.test(t), t.slice(0, 300));
  ok(`${vp.name} live: absent values say why`, (await page.$$('#rg-body [data-null="not-recorded"]')).length >= 2);
  ok(`${vp.name} live: FDV and TVL apart from the cap`, /Measured separately/.test(t));
  ok(`${vp.name} live: one record call and one cap call, both GET, both read-only paths`, st.calls.filter((c) => c.startsWith("/api/v1/assets/")).length === 2);
  ok(`${vp.name} live: panel heading is an h2 after the rating`, (await page.$$eval("h2", (l) => l.map((h) => h.id))).includes("rg-h"));
  await page.focus("#rg-body .rg-prov summary");
  await page.keyboard.press("Enter");
  ok(`${vp.name} keyboard: provenance disclosure opens with Enter`, await page.$eval("#rg-body .rg-prov", (d) => d.open));
  ok(`${vp.name} no horizontal page overflow`, !(await H.horizontalOverflow(page)));
  const pale = await lowContrast(page, ["#rg-body .rg-facts dt", "#rg-body .rg-null", "#rg-body .rg-note", "#rg-body .rg-meta"]);
  ok(`${vp.name} text contrast: labels, missing values and notes at least 4.5:1`, !pale.length, pale);
  await ctx.close();

  // Licence withholding.
  ({ ctx, page } = await open(browser, base, vp, stub(R.record_withheld, R.cap_price_withheld)));
  const w = await txt(page);
  ok(`${vp.name} withheld: name and decimals listed as withheld under a source licence`, (await page.$$('#rg-body [data-null="licence"]')).length >= 3 && /Withheld under a source licence/.test(w));
  ok(`${vp.name} withheld: price labelled, cap still shown`, /Price: Withheld under a source licence/.test(w) && /\$1,000\.00/.test(w));
  await ctx.close();

  // Tombstone, with as_of kept on the successor link (a shareable return path).
  const asOf = man.cohorts[0].snapshots[0];
  ({ ctx, page } = await open(browser, base, vp, stub(R.record_tombstoned, R.cap_none_yet), { asOf }));
  const succ = R.record_tombstoned.body.data.tombstone.successors[0];
  ok(`${vp.name} tombstone: banner with successor link on this site keeping as_of`, (await page.getAttribute("#rg-body [data-successor]", "href")) === `/research/asset/?id=${succ}&as_of=${asOf}`);
  ok(`${vp.name} tombstone: no capitalisation shown for a retired id`, !/capitalisation/i.test(await txt(page)));
  await ctx.close();

  ({ ctx, page } = await open(browser, base, vp, stub(R.record_not_found, R.cap_unavailable)));
  ok(`${vp.name} not found: says not in the public registry`, (await page.getAttribute("#rg-body [data-registry]", "data-registry")) === "not-found");
  await ctx.close();

  // A 404 without the v1 not_found envelope (no dispatcher, Pages HTML 404) is the service not answering.
  ({ ctx, page } = await open(browser, base, vp, stub({ status: 404, body: { error: "stubbed" } }, R.cap_unavailable)));
  ok(`${vp.name} plain 404: unavailable, never "not in the public registry"`, (await page.getAttribute("#rg-body [data-registry]", "data-registry")) === "unavailable" && !/not in the public registry/.test(await txt(page)));
  await ctx.close();

  ({ ctx, page } = await open(browser, base, vp, stub(R.cap_unavailable, R.cap_unavailable)));
  ok(`${vp.name} registry 503: unavailable, not an empty record; rating unaffected`, /This is not an empty record/.test(await txt(page)) && !!(await page.$("#ra-body .ra-cite")));
  await ctx.close();

  ({ ctx, page } = await open(browser, base, vp, stub(R.record_populated, R.cap_unavailable)));
  ok(`${vp.name} cap 503 beside a record: record shown, cap says no figure`, /XYZ/.test(await txt(page)) && (await page.$('#rg-body [data-cap="unavailable"]')) !== null && !/\$/.test(await txt(page)));
  await ctx.close();

  ({ ctx, page } = await open(browser, base, vp, stub(R.record_populated, R.cap_none_yet)));
  ok(`${vp.name} none-yet: not in a published snapshot, no figure`, /Not in a published snapshot/.test(await txt(page)) && !/\$/.test(await txt(page)));
  await ctx.close();
}

// The page carries the registry's client only when there is a registry to read.
async function clientFile(browser, base, vp) {
  const visit = async (live, cut) => {
    const st = stub(R.record_populated, R.cap_populated), { ctx, page } = await H.newPage(browser, base, { width: vp.width, height: vp.height, api: st.api });
    if (live) await page.addInitScript(() => { window.DEFI_REGISTRY_LIVE = true; });
    if (cut) await page.route("**/assets/js/api-client.js", (route) => route.abort());
    let asked = 0;
    page.on("request", (r) => { if (r.url().endsWith("/api-client.js")) asked++; });
    await page.goto(`${base}/research/asset/?id=${AID}`);
    await settled(page);
    const seen = { asked, panel: await txt(page), rating: !!(await page.$("#ra-body .ra-cite")), calls: registryCalls(st).length };
    await ctx.close();
    return seen;
  };
  let v = await visit(false);
  ok(`${vp.name} off by default: the registry's client is not fetched`, v.asked === 0 && v.rating, v);
  v = await visit(true);
  ok(`${vp.name} live: the registry's client is fetched once, then the record is read`, v.asked === 1 && v.calls === 2 && /XYZ/.test(v.panel), v);
  v = await visit(true, true);
  ok(`${vp.name} live, the client does not load: unavailable, not an empty record; rating unaffected`, v.calls === 0 && /did not answer.*This is not an empty record/.test(v.panel) && v.rating, v);
}

(async () => {
  ok("a research fixture asset id and a ticker with several matches were found", !!AID && !!SYM, [AID, SYM]);
  const server = await H.serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  try {
    for (const vp of VIEWPORTS) await run(browser, base, vp);
    for (const vp of VIEWPORTS) await clientFile(browser, base, vp);
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${T.passed}/${T.passed + T.failed} passed`);
  if (T.failed) process.exit(1);
})().catch((e) => { console.error(e); process.exit(1); });
