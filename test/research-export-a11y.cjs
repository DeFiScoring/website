#!/usr/bin/env node
// Evidence export on the asset detail page (#222) in a real Chromium at
// 1280px, 390px and 200% zoom: keyboard-reachable named controls, completion
// and failure announced, and the downloaded values equal what the page shows
// for the same snapshot.
//
// Not part of `npm test` (needs a built site and a browser). CI runs it in the
// tests.yml site build job. Locally: npm run build && node test/research-export-a11y.cjs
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

const settled = (page) => page.waitForFunction(() => {
  const b = document.getElementById("ra-body");
  return b && !b.hasAttribute("aria-busy") && !b.querySelector('[data-state="loading"]');
}, null, { timeout: 10000 });
const live = (page) => page.evaluate(() => (document.querySelector("#research-asset [data-defi-live]") || {}).textContent || "");
// The failure a reader sees in the export section; "" when there is none.
const shown = (page) => page.$$eval('[data-section="export"] [data-state="error"]', (es) => es.filter((e) => e.offsetParent !== null).map((e) => e.innerText.replace(/\s+/g, " ").trim()).join(" | "));
const fits = (page, vp) => page.evaluate((w) => document.documentElement.scrollWidth <= w, vp.width);

async function open(browser, base, vp, url, route) {
  const { ctx, page, errors } = await H.newPage(browser, base, { width: vp.width, height: vp.height });
  if (route) await ctx.route(route.glob, route.handler);
  await page.goto(base + url);
  await settled(page);
  return { ctx, page, errors };
}
// Press Enter on a focused control and collect the download it starts.
async function grab(page, sel) {
  await page.focus(sel);
  const [dl] = await Promise.all([page.waitForEvent("download", { timeout: 5000 }), page.keyboard.press("Enter")]);
  const file = await dl.path();
  return { name: dl.suggestedFilename(), text: fs.readFileSync(file, "utf8") };
}

async function rated(browser, base, vp) {
  const { ctx, page, errors } = await open(browser, base, vp, `/research/asset/?id=${id("AUR")}`);
  const sec = '[data-section="export"]';
  ok(`${vp.name} AUR: export section with named controls`, /Download JSON\s+for Aurelia/.test(await page.$eval(`${sec} [data-export="json"]`, (b) => b.textContent)) &&
    /Download CSV\s+for Aurelia/.test(await page.$eval(`${sec} [data-export="csv"]`, (b) => b.textContent)));
  ok(`${vp.name} AUR: a page view does not load the export code`, !(await page.evaluate(() => !!window.DefiResearchExport)));
  await ctx.route("**/research-export.js", (r) => r.abort());
  let early = false;
  const onEarly = () => { early = true; };
  page.on("download", onEarly);
  await page.focus(`${sec} [data-export="json"]`);
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => /Export failed/.test((document.querySelector("#research-asset [data-defi-live]") || {}).textContent || ""), null, { timeout: 5000 }).catch(() => {});
  ok(`${vp.name} AUR: export code that does not load is announced, nothing downloaded`, /Export failed: part of this page did not load\./.test(await live(page)) && !early, await live(page));
  ok(`${vp.name} AUR: that failure is shown beside the buttons, focus stays on the button`,
    /^\S+ Something went wrong · Export Part of this page did not load\. Nothing was downloaded\. Press the button to try again\.$/.test(await shown(page)) &&
    await page.evaluate(() => document.activeElement.matches('[data-export="json"]')), await shown(page));
  page.off("download", onEarly);
  await ctx.unroute("**/research-export.js");
  const j = await grab(page, `${sec} [data-export="json"]`);
  const x = JSON.parse(j.text);
  ok(`${vp.name} AUR JSON: the shown failure is gone once the file is there`, (await shown(page)) === "", await shown(page));
  ok(`${vp.name} AUR JSON: file named by symbol, identifier and snapshot`, j.name === `AUR_${id("AUR")}_ds-demo-2026-12-01.json`, j.name);
  await page.waitForFunction(() => /Exported AUR snapshot 2026-12-01 as JSON/.test((document.querySelector("#research-asset [data-defi-live]") || {}).textContent || ""), null, { timeout: 3000 }).catch(() => {});
  ok(`${vp.name} AUR JSON: completion announced with the value count`, /Exported AUR snapshot 2026-12-01 as JSON, \d+ values\./.test(await live(page)), await live(page));

  // Page versus export: the same snapshot shows the same values.
  const pageDims = await page.$$eval("tr[data-dim]", (trs) => trs.map((tr) => ({ key: tr.dataset.dim, sev: tr.children[2].innerText.trim(), contrib: tr.querySelector("[data-contribution]").innerText.trim() })));
  const exDims = x.dimensions.map((d) => ({ key: d.key, sev: d.severity.value, contrib: d.contribution.value }));
  ok(`${vp.name} AUR: dimension severities and contributions equal the page's`, JSON.stringify(pageDims) === JSON.stringify(exDims), { pageDims, exDims });
  const rating = await page.$eval(".ra-rating", (e) => e.innerText);
  ok(`${vp.name} AUR: overall severity, model and snapshot equal the page's`, rating.includes(x.rating.value.value) && rating.includes(x.snapshot.model_version) && x.snapshot.as_of.startsWith("2026-12-01"));
  const facts = await page.$eval(".ra-facts", (e) => e.innerText);
  const capShown = "$" + Number(x.capitalization.value.value).toLocaleString("en-US");
  ok(`${vp.name} AUR: capitalization equals the page's`, facts.includes(capShown), capShown);

  const c = await grab(page, `${sec} [data-export="csv"]`);
  ok(`${vp.name} AUR CSV: header and one row per value`, c.text.startsWith('"section","item","field","value","unit"') && c.text.split("\r\n").length > 30);
  ok(`${vp.name} AUR: no horizontal page scroll`, await fits(page, vp));
  ok(`${vp.name} AUR: no page errors`, errors.length === 0, errors);
  await ctx.close();
}

async function cases(browser, base, vp) {
  let o = await open(browser, base, vp, `/research/asset/?id=${id("AUR")}&as_of=2026-11-24`);
  ok(`${vp.name} historical: section says the snapshot is superseded`, /has been superseded/.test(await o.page.$eval('[data-section="export"]', (s) => s.innerText)));
  let x = JSON.parse((await grab(o.page, '[data-export="json"]')).text);
  ok(`${vp.name} historical: exports that snapshot, marked superseded`, x.snapshot.as_of.startsWith("2026-11-24") && x.snapshot.superseded_by && x.snapshot.model_version === "asset-2026.11-demo");
  await o.ctx.close();

  // N18: the snapshot named before the click is the one in the file, also when
  // as_of falls between snapshots and resolves to the one in force.
  o = await open(browser, base, vp, `/research/asset/?id=${id("AUR")}&as_of=2026-11-30`);
  const named = await o.page.$eval('[data-section="export"] .ra-lead .rs-id', (e) => e.textContent);
  const g = await grab(o.page, '[data-export="json"]');
  x = JSON.parse(g.text);
  ok(`${vp.name} as_of between snapshots: snapshot named before download is the one exported`,
    named === "ds-demo-2026-11-24" && x.snapshot.snapshot_id === named && g.name.endsWith(`_${named}.json`), { named, got: x.snapshot.snapshot_id, file: g.name });
  await o.ctx.close();

  o = await open(browser, base, vp, `/research/asset/?id=${id("FLX")}`);
  x = JSON.parse((await grab(o.page, '[data-export="json"]')).text);
  ok(`${vp.name} withheld (FLX): reason codes and missing inputs, no rating value`, !("value" in x.rating) && x.rating.reason_codes.includes("override_withholding") && x.rating.missing_inputs.length > 0);
  await o.ctx.close();

  o = await open(browser, base, vp, `/research/asset/?id=${id("CVO")}`);
  const t = (await grab(o.page, '[data-export="csv"]')).text;
  ok(`${vp.name} licence (CVO): restricted figure absent, marker present`, !/4100000/.test(t) && /withheld_under_licence/.test(t));
  await o.ctx.close();

  o = await open(browser, base, vp, `/research/asset/?id=${id("AUR")}`, { glob: "**/assets/fixtures/research/licences.json", handler: (r) => r.fulfill({ status: 503, body: "" }) });
  await o.page.focus('[data-export="json"]');
  let got = false;
  o.page.once("download", () => { got = true; });
  await o.page.keyboard.press("Enter");
  await o.page.waitForFunction(() => /Export failed/.test((document.querySelector("#research-asset [data-defi-live]") || {}).textContent || ""), null, { timeout: 5000 }).catch(() => {});
  ok(`${vp.name} register unavailable: failure announced, nothing downloaded`, /Export failed: The licence register could not be loaded/.test(await live(o.page)) && !got, await live(o.page));
  ok(`${vp.name} register unavailable: shown beside the buttons with the reason, and no error code`,
    /The licence register could not be loaded\. Without it, restricted values cannot be left out\. Nothing was downloaded\. Press the button to try again\.$/.test(await shown(o.page)) && !/HTTP|503/.test(await shown(o.page) + await live(o.page)), await shown(o.page));
  await o.ctx.close();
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
    }
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${T.passed}/${T.passed + T.failed} passed`);
  process.exit(T.failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
