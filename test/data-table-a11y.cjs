#!/usr/bin/env node
// Shared table (#535) in a real Chromium, without a site build: the page is
// assembled from assets/js/state.js, assets/js/data-table.js and
// assets/css/research.css plus the synthetic fixture test/fixtures/data-table.json.
//
// Covers: keyboard operation of sort, density, column chooser and paging;
// aria-sort; one live region announcing each change; a paginated table that
// never sorts client-side; withheld/unavailable cells last both ways; the
// downloaded file equal to the visible rows; sticky header and pinned column;
// no page-level horizontal scroll at 390px and at 200% zoom (640 CSS px).
// Then a timing baseline: render and sort cost at 100…5000 rows, repeated,
// reported as median and spread with the runner profile (#535: "row count at
// which interaction becomes slow is measured … and recorded").
//
//   node test/data-table-a11y.cjs            # checks + timing table
//   node test/data-table-a11y.cjs --json out # also write the timing JSON
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");

const ROOT = path.resolve(__dirname, "..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
const FX = JSON.parse(read("test/fixtures/data-table.json"));
const T = H.counter();
const ok = T.check;

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Table</title><style>${read("assets/css/research.css")}
body{margin:16px;font-family:system-ui,sans-serif;background:#15151d;color:#eee}.defi-sr-only{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}</style></head>
<body><main data-defi-view><h1>Demo table</h1><div id="host"></div></main>
<script>${read("assets/js/state.js")}</script><script>${read("assets/js/data-table.js")}</script><script>${read("assets/js/data-table-controls.js")}</script>
<script>
window.FX = ${JSON.stringify(FX)};
window.COLUMNS = [
  { key: "rank", label: "Rank", quantity: "count", sort: "number", serverSort: "rank",
    status: function (r) { return r.withheld ? { state: "withheld", text: "Withheld", reason: "Pending review" } : null; } },
  { key: "name", label: "Asset", rowHeader: true, sort: "text", cell: function (r) { return r.name + ' <span class="rs-sub">' + r.symbol + " · " + r.asset_id + "</span>"; } },
  { key: "symbol", label: "Ticker", sort: "text", optional: true },
  { key: "cap_usd", label: "Circulating cap (USD)", quantity: "usd", sort: "number" },
  { key: "severity", label: "Risk severity", quantity: "severity", sort: "number",
    status: function (r) { return r.withheld ? { state: "withheld", text: "Withheld" } : null; } },
  { key: "coverage", label: "Coverage", quantity: "percent", sort: "number", optional: true },
];
window.calls = [];
window.makeSpec = function (opts) {
  opts = opts || {};
  var rows = opts.rows || FX.rows, size = 25, pg = opts.page || 1;
  var paged = !opts.complete;
  return {
    id: "demo", caption: { title: "Demo cohort", asOf: FX.as_of, denominator: rows.length },
    columns: COLUMNS, rows: paged ? rows.slice((pg - 1) * size, pg * size) : rows, rowKey: function (r) { return r.asset_id; },
    complete: !paged,
    sort: paged ? { key: "rank", dir: "ascending", onSort: function (k, d) { calls.push(["sort", k, d]); } } : null,
    paging: paged ? { page: pg, pages: Math.ceil(rows.length / size), total: rows.length, onPage: function (p) { calls.push(["page", p]); } } : null,
    features: { stickyHeader: true, pinFirst: true, density: true, chooser: true, download: true },
    download: { name: "demo-cohort", meta: { as_of: FX.as_of, filters: { cohort: "demo" }, model_version: FX.model_version, snapshot_id: FX.snapshot_id, demo: true } },
    onState: function (s) { calls.push(["state", s.density, (s.cols || []).join(",")]); },
  };
};
window.boot = function (opts) { window.t = DefiTable.mount(document.getElementById("host"), makeSpec(opts)); };
</script></body></html>`;

const VPS = [{ name: "1280px", width: 1280, height: 900 }, { name: "390px", width: 390, height: 844 }, { name: "200% zoom", width: 640, height: 450 }];

async function open(browser, vp, opts) {
  const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, acceptDownloads: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.setContent(PAGE);
  await page.evaluate((o) => window.boot(o), opts || {});
  return { ctx, page, errors };
}
const rowIds = (page) => page.$$eval("#demo tbody tr", (trs) => trs.map((tr) => tr.dataset.row));
const live = (page) => page.waitForFunction(() => (document.querySelector("[data-defi-live]") || {}).textContent, null, { timeout: 3000 })
  .then(() => page.evaluate(() => document.querySelector("[data-defi-live]").textContent));
const tabTo = async (page, sel, max = 60) => {
  for (let i = 0; i < max; i++) {
    await page.keyboard.press("Tab");
    if (await page.evaluate((s) => document.activeElement && document.activeElement.matches(s), sel)) return true;
  }
  return false;
};

async function behaviour(browser, vp) {
  // --- Paginated (API order, server sort) ---
  let { ctx, page, errors } = await open(browser, vp);
  const apiOrder = FX.rows.slice(0, 25).map((r) => r.asset_id);
  ok(`${vp.name} paged: rows in API order`, JSON.stringify(await rowIds(page)) === JSON.stringify(apiOrder));
  ok(`${vp.name} paged: rank header carries aria-sort from the API`, await page.$eval('#demo th[data-col="rank"]', (th) => th.getAttribute("aria-sort")) === "ascending");
  ok(`${vp.name} paged: cap column is not sortable (no server sort)`, !(await page.$('#demo th[data-col="cap_usd"] button')));
  ok(`${vp.name} paged: keyboard reaches the rank sort`, await tabTo(page, '#demo th[data-col="rank"] .dt-sort'));
  await page.keyboard.press("Enter");
  ok(`${vp.name} paged: sort asks the screen (server), rows unchanged`, JSON.stringify(await page.evaluate(() => calls[calls.length - 1])) === JSON.stringify(["sort", "rank", "descending"]) &&
    JSON.stringify(await rowIds(page)) === JSON.stringify(apiOrder));
  ok(`${vp.name} paged: keyboard reaches Next page`, await tabTo(page, '.dt-paging [data-page="2"]'));
  await page.keyboard.press("Enter");
  ok(`${vp.name} paged: Next page calls the screen with page 2`, JSON.stringify(await page.evaluate(() => calls[calls.length - 1])) === '["page",2]');
  ok(`${vp.name} paged: Previous page is disabled on page 1`, await page.$eval(".dt-paging .dt-page--off", (e) => e.getAttribute("aria-disabled")) === "true");
  // Shuffled API page renders in the given order even after a sort attempt.
  await page.evaluate(() => { var s = makeSpec(); s.rows = s.rows.slice().reverse(); t.update(s); });
  ok(`${vp.name} paged: shuffled API page renders as given`, JSON.stringify(await rowIds(page)) === JSON.stringify(apiOrder.slice().reverse()));
  // Layout
  const over = await page.evaluate(() => document.documentElement.scrollWidth);
  ok(`${vp.name}: no page-level horizontal scroll`, over <= vp.width, over);
  const region = await page.$eval(".dt-scroll", (r) => ({ role: r.getAttribute("role"), tab: r.tabIndex, name: r.getAttribute("aria-labelledby"), scrolls: r.scrollWidth > r.clientWidth || r.scrollHeight > r.clientHeight }));
  ok(`${vp.name}: table scroll region is named by the caption, and a Tab stop exactly while it scrolls`, region.role === "region" && region.tab === (region.scrolls ? 0 : -1) && region.name === "demo-cap", region);
  const sticky = await page.$eval('#demo thead th[data-col="cap_usd"]', (th) => getComputedStyle(th).position);
  const pin = await page.$eval("#demo tbody tr th", (th) => ({ pos: getComputedStyle(th).position, pin: th.classList.contains("dt-pin") }));
  ok(`${vp.name}: header sticky, identifying column pinned`, sticky === "sticky" && pin.pos === "sticky" && pin.pin, { sticky, pin });
  if (vp.width < 700) {
    // How far the table overflows depends on the fonts of the machine. The region is narrowed
    // for this check, so the table always scrolls past the columns before the pinned one.
    await page.$eval(".dt-scroll", (r) => { r.style.maxWidth = Math.min(r.clientWidth, r.scrollWidth - 200) + "px"; });
    const before = await page.$eval("#demo tbody tr th", (th) => th.getBoundingClientRect().left);
    await page.$eval(".dt-scroll", (r) => { r.scrollLeft = 400; });
    const after = await page.$eval("#demo tbody tr th", (th) => th.getBoundingClientRect().left);
    const scrolled = await page.$eval(".dt-scroll", (r) => r.scrollLeft);
    const edge = await page.$eval(".dt-scroll", (r) => r.getBoundingClientRect().left);
    // Without the pin the cell would sit at before - scrolled (off-region); pinned, it holds the region's left edge.
    ok(`${vp.name}: pinned column holds the region's left edge while the table scrolls`, scrolled > 0 && Math.abs(after - edge) < 2 && before - scrolled < edge - 2, { before, after, edge, scrolled });
    await page.$eval(".dt-scroll", (r) => { r.style.maxWidth = ""; r.scrollLeft = 0; });
  }
  ok(`${vp.name}: no page errors`, errors.length === 0, errors);
  await ctx.close();

  // --- Complete (client sort, chooser, density, download) ---
  ({ ctx, page, errors } = await open(browser, vp, { complete: true }));
  ok(`${vp.name} complete: keyboard reaches the cap sort`, await tabTo(page, '#demo th[data-col="cap_usd"] .dt-sort'));
  await page.keyboard.press("Enter");
  let ids = await rowIds(page);
  ok(`${vp.name} complete: ascending, missing cap last`, ids[ids.length - 1] === FX.rows[7].asset_id && await page.$eval('#demo th[data-col="cap_usd"]', (t) => t.getAttribute("aria-sort")) === "ascending");
  ok(`${vp.name} complete: focus stays on the sort button`, await page.evaluate(() => document.activeElement.matches('th[data-col="cap_usd"] .dt-sort')));
  ok(`${vp.name} complete: sort announced once in the live region`, /Sorted by Circulating cap \(USD\), ascending\./.test(await live(page)) &&
    await page.$$eval("[data-defi-live]", (l) => l.length) === 1);
  await page.keyboard.press("Enter");
  ids = await rowIds(page);
  ok(`${vp.name} complete: descending, missing cap still last`, ids[ids.length - 1] === FX.rows[7].asset_id && ids[0] === FX.rows[0].asset_id);
  await page.focus('#demo th[data-col="severity"] .dt-sort');
  await page.keyboard.press("Enter");
  ids = await rowIds(page);
  ok(`${vp.name} complete: withheld severity sorts last`, ids[ids.length - 1] === FX.rows[3].asset_id);
  ok(`${vp.name} complete: withheld and unavailable cells show a status`, await page.$eval(`#demo tr[data-row="${FX.rows[3].asset_id}"] td[data-status="withheld"]`, (td) => /Withheld/.test(td.textContent)) &&
    await page.$eval(`#demo tr[data-row="${FX.rows[7].asset_id}"]`, (tr) => !!tr.querySelector('[data-state="unavailable"]')));

  // Density by keyboard
  ok(`${vp.name}: keyboard reaches Compact`, await tabTo(page, '[data-density="compact"]'));
  await page.keyboard.press("Space");
  ok(`${vp.name}: Compact pressed, class set, URL state reported`, await page.$eval('[data-density="compact"]', (b) => b.getAttribute("aria-pressed")) === "true" &&
    await page.$eval("#demo", (t) => t.classList.contains("dt--compact")) && JSON.stringify(await page.evaluate(() => calls[calls.length - 1])).includes('"compact"'));
  ok(`${vp.name}: density change announced`, /Compact rows\./.test(await live(page)));
  // Column chooser by keyboard
  ok(`${vp.name}: keyboard reaches Columns`, await tabTo(page, ".dt-chooser > summary"));
  await page.keyboard.press("Enter");
  ok(`${vp.name}: keyboard reaches the Coverage toggle`, await tabTo(page, '[data-col-toggle="coverage"]', 6));
  await page.keyboard.press("Space");
  ok(`${vp.name}: Coverage hidden, chooser stays open with focus kept`, !(await page.$('#demo th[data-col="coverage"]')) &&
    await page.$eval(".dt-chooser", (d) => d.open) && await page.evaluate(() => document.activeElement.matches('[data-col-toggle="coverage"]')));
  ok(`${vp.name}: column change announced`, /Coverage column hidden\./.test(await live(page)));

  // Download equals the visible rows
  const [dl] = await Promise.all([page.waitForEvent("download"), page.click("[data-download]")]);
  const file = JSON.parse(fs.readFileSync(await dl.path(), "utf8"));
  const visible = await rowIds(page);
  const visCols = await page.$$eval("#demo thead th", (ths) => ths.map((t) => t.dataset.col));
  ok(`${vp.name}: download name marks demo and snapshot`, dl.suggestedFilename() === `demo-cohort-${FX.snapshot_id}-demo.json`, dl.suggestedFilename());
  ok(`${vp.name}: downloaded rows equal visible rows and columns`, file.rows.length === visible.length &&
    file.rows.every((r, i) => r.name === FX.rows.find((x) => x.asset_id === visible[i]).name) && file.columns.map((c) => c.key).join() === visCols.join(), { n: file.rows.length, cols: file.columns.map((c) => c.key), visCols });
  ok(`${vp.name}: download carries as_of, filters, model version, snapshot id, demo`, file.as_of === FX.as_of && file.filters.cohort === "demo" &&
    file.model_version === FX.model_version && file.snapshot_id === FX.snapshot_id && file.demo === true);
  ok(`${vp.name}: no page errors (complete)`, errors.length === 0, errors);
  await ctx.close();
}

// A region is a Tab stop only while there is something to scroll. The HTML is
// put into the page as the screens do it, without a call of its own.
async function tabStops(browser) {
  const { ctx, page, errors } = await open(browser, { width: 900, height: 700 });
  await page.addScriptTag({ path: require.resolve("axe-core/axe.min.js") });
  await page.evaluate(() => {
    window.small = (word, id) => DefiTable.html({ id: id || "small", caption: { title: "Small table" }, complete: true, rows: [{ a: word, b: "two" }], columns: [{ key: "a", label: "One" }, { key: "b", label: "Two" }] });
    document.getElementById("host").innerHTML = '<a href="#before" id="before">Before</a><div id="slot"></div><a href="#after" id="after">After</a>';
  });
  const put = (word) => page.evaluate((w) => { document.getElementById("slot").innerHTML = small(w); }, word);
  // Two frames: the observers answer before the second one is painted.
  const at = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => {
    const e = document.querySelector("#slot .dt-scroll"); r({ scrolls: e.scrollWidth > e.clientWidth, stop: e.tabIndex === 0 });
  }))));
  const is = async (name, scrolls) => { const s = await at(); ok(`tab stop, ${name}`, s.scrolls === scrolls && s.stop === scrolls, s); };
  const next = async () => { await page.focus("#before"); await page.keyboard.press("Tab"); return page.evaluate(() => document.activeElement.id || document.activeElement.className); };
  const axe = async () => (await page.evaluate(() => axe.run("#slot", { runOnly: { type: "rule", values: ["scrollable-region-focusable"] } }))).violations.length;

  await put("short");
  await is("a table that fits: none", false);
  ok("tab stop, a table that fits: Tab goes past it", await next() === "after");
  ok("tab stop, a table that fits: still a named region", await page.getByRole("region", { name: "Small table" }).count() === 1);
  await page.evaluate(() => { document.querySelector("#small td").textContent = "w".repeat(200); });
  await is("a cell that became longer: there", true);
  ok("tab stop, scrolling table: reached with Tab", await next() === "dt-scroll");
  await page.keyboard.press("ArrowRight");
  ok("tab stop, scrolling table: the arrow key scrolls it", await page.waitForFunction(() => document.querySelector("#slot .dt-scroll").scrollLeft > 0, null, { timeout: 3000 }).then(() => true, () => false));
  ok("tab stop, scrolling table: axe finds it reachable", await axe() === 0);
  // The stop is not taken from under the reader; it goes once the focus has left.
  await page.evaluate(() => { document.querySelector("#small td").textContent = "short"; });
  await at();
  ok("tab stop, content became shorter while focused: the focus stays", await page.evaluate(() => document.activeElement.className) === "dt-scroll");
  await page.focus("#after");
  await page.waitForTimeout(50);
  await is("content became shorter, focus elsewhere: gone", false);

  await put("n".repeat(40));
  await is("new HTML in the same place, wide window: none", false);
  await page.setViewportSize({ width: 320, height: 700 });
  await is("narrower window: there", true);
  await page.setViewportSize({ width: 900, height: 700 });
  await is("wide window again: gone", false);
  await page.addStyleTag({ content: "#small { font-size: 72px; }" });
  await is("larger text: there", true);
  await page.evaluate(() => { document.getElementById("slot").hidden = true; });
  await at();
  await page.evaluate(() => { document.getElementById("slot").hidden = false; });
  await is("hidden and shown again: there", true);
  await page.evaluate(() => { document.querySelector("#slot .dt-scroll").style.overflow = "visible"; document.querySelector("#small td").textContent += "n"; });
  ok("tab stop, a region that is not a scroller: none", !(await at()).stop);
  ok("tab stops: no page errors", errors.length === 0, errors);
  await ctx.close();
}

async function timing(browser) {
  const SIZES = [100, 500, 1000, 2500, 5000];
  const RUNS = 5;
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  await page.setContent(PAGE);
  const out = [];
  for (const n of SIZES) {
    const r = await page.evaluate(({ n, runs }) => {
      var base = FX.rows, rows = [];
      for (var i = 0; i < n; i++) { var b = base[i % base.length]; rows.push(Object.assign({}, b, { asset_id: b.asset_id + "_" + i, name: b.name + " " + i })); }
      var render = [], sort = [];
      for (var k = 0; k < runs; k++) {
        var fresh = document.createElement("div"); fresh.id = "host";
        document.getElementById("host").replaceWith(fresh);
        var t0 = performance.now();
        DefiTable.mount(fresh, makeSpec({ complete: true, rows: rows }));
        void document.body.offsetHeight;
        render.push(performance.now() - t0);
        var btn = document.querySelector('#demo th[data-col="cap_usd"] .dt-sort');
        var t1 = performance.now();
        if (btn) btn.click();
        void document.body.offsetHeight;
        sort.push(performance.now() - t1);
      }
      return { render: render, sort: sort };
    }, { n, runs: RUNS });
    const stat = (a) => { const s = [...a].sort((x, y) => x - y); return { median: +s[Math.floor(s.length / 2)].toFixed(1), min: +s[0].toFixed(1), max: +s[s.length - 1].toFixed(1) }; };
    out.push({ rows: n, render_ms: stat(r.render), sort_ms: stat(r.sort) });
  }
  await ctx.close();
  return out;
}

(async () => {
  const browser = await chromium.launch(H.chromiumLaunchOptions ? H.chromiumLaunchOptions() : {});
  try {
    for (const vp of VPS) await behaviour(browser, vp);
    await tabStops(browser);
    const t = await timing(browser);
    const profile = { cpus: os.cpus().length, cpu: (os.cpus()[0] || {}).model, mem_gb: Math.round(os.totalmem() / 2 ** 30), chromium: browser.version(), node: process.version, runs: 5 };
    console.log("\n  timing (complete table, client sort; ms, median [min–max] of 5):");
    for (const r of t) console.log(`    ${String(r.rows).padStart(5)} rows  render ${r.render_ms.median} [${r.render_ms.min}–${r.render_ms.max}]  sort ${r.sort_ms.median} [${r.sort_ms.min}–${r.sort_ms.max}]`);
    console.log("    runner:", JSON.stringify(profile));
    ok("timing measured at every size", t.length === 5 && t.every((r) => r.render_ms.median > 0));
    const j = process.argv.indexOf("--json");
    if (j > 0 && process.argv[j + 1]) fs.writeFileSync(process.argv[j + 1], JSON.stringify({ measured_at: new Date().toISOString(), profile, timing: t }, null, 2) + "\n");
  } finally {
    await browser.close();
  }
  console.log(`\n${T.passed}/${T.passed + T.failed} passed`);
  process.exit(T.failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
