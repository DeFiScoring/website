#!/usr/bin/env node
// Registry record panel on /research/asset/ in a real Chromium at 1280px,
// 390px and 200% zoom. The Read API v1 is stubbed with real recorded handler
// responses (test/fixtures/read-api/recorded.json).
//
// Off by default: no window.DEFI_REGISTRY_LIVE → no /api/v1/assets call, and
// the panel says it is not connected (no figure). Live: populated record with
// capitalisation, licence-withheld fields, tombstone with successor link that
// keeps as_of, not found, registry 503 (not an empty record), capitalisation
// 503 next to a record, none-yet. The rating above is unaffected in every
// case. Keyboard reaches the provenance disclosure; no horizontal overflow.
//
// Not part of `npm test` (needs _site/ and a browser). Locally:
// bundle exec jekyll build && node test/registry-record-a11y.cjs
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");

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

// A research fixture asset id, so the rating above renders.
function firstAssetId() {
  const c = man.cohorts[0];
  const rows = JSON.parse(fs.readFileSync(path.join(H.SITE, "assets/fixtures/research", "rankings-" + c.id + "-" + c.snapshots[0] + ".json"), "utf8")).rows;
  return rows[0].asset_id;
}
let AID;
try { AID = firstAssetId(); } catch (e) { AID = null; }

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
const settled = (page) => page.waitForFunction(() => {
  const b = document.getElementById("rg-body"), r = document.getElementById("ra-body");
  return b && b.children.length > 0 && !b.hasAttribute("aria-busy") && r && !!r.querySelector(".ra-cite, [data-state]:not([data-state=\"loading\"])");
}, null, { timeout: 10000 });

async function open(browser, base, vp, st, { live = true, asOf = "" } = {}) {
  const { ctx, page, errors } = await H.newPage(browser, base, { width: vp.width, height: vp.height, api: st.api });
  if (live) await page.addInitScript(() => { window.DEFI_REGISTRY_LIVE = true; });
  await page.goto(`${base}/research/asset/?id=${AID}${asOf ? "&as_of=" + asOf : ""}`);
  await settled(page);
  return { ctx, page, errors };
}
const txt = (page) => page.textContent("#rg-body");

async function run(browser, base, vp) {
  // Off by default.
  let st = stub(R.record_populated, R.cap_populated);
  let { ctx, page, errors } = await open(browser, base, vp, st, { live: false });
  ok(`${vp.name} off by default: says not connected, no figure, no registry call`, /not connected in this build/.test(await txt(page)) && !/\$/.test(await txt(page)) && !st.calls.some((c) => c.startsWith("/api/v1/assets")), st.calls);
  ok(`${vp.name} off by default: rating still renders`, !!(await page.$("#ra-body .ra-cite")));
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

(async () => {
  ok("a research fixture asset id was found", !!AID);
  const server = await H.serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  try {
    for (const vp of VIEWPORTS) await run(browser, base, vp);
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${T.passed}/${T.passed + T.failed} passed`);
  if (T.failed) process.exit(1);
})().catch((e) => { console.error(e); process.exit(1); });
