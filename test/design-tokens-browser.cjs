// Design tokens in a real page (#533): computed values, both themes.
//
//   npm run build && SITE_DIR=dist node test/design-tokens-browser.cjs
//
// Checks: the legacy aliases and the tokens resolve to the same computed colour;
// charts drawn through assets/js/charts.js take their colours from tokens in
// both themes (Chart.js is replaced by a recorder, so no CDN is needed); the
// research index and asset detail render in the light theme at 1280px and
// 390px with no horizontal scroll and readable text; the default stays dark.
// Not in `npm test` (browser suites run from the workflow, owned by S03).
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");

const T = H.counter();
const ok = T.check;
const tokens = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "docs/design/tokens.json"), "utf8"));
const ASSET = JSON.parse(fs.readFileSync(path.join(H.SITE, "assets/fixtures/research/assets", fs.readdirSync(path.join(H.SITE, "assets/fixtures/research/assets"))[0]), "utf8")).asset.asset_id;

const rgb = (hex) => {
  const h = hex.replace("#", "");
  return `rgb(${parseInt(h.slice(0, 2), 16)}, ${parseInt(h.slice(2, 4), 16)}, ${parseInt(h.slice(4, 6), 16)})`;
};
// Runs before <html> exists, so set the attribute as soon as the root appears.
const LIGHT_INIT = () => {
  const set = () => document.documentElement && document.documentElement.setAttribute("data-theme", "light");
  if (!set()) new MutationObserver((_, o) => { if (document.documentElement) { set(); o.disconnect(); } }).observe(document, { childList: true });
};

// Contrast of two computed rgb() strings.
function contrast(a, b) {
  const p = (s) => s.match(/[\d.]+/g).slice(0, 3).map(Number);
  const L = (c) => { const f = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]); };
  const x = L(p(a)), y = L(p(b));
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

async function charts(browser, base) {
  console.log("\ncharts.js reads tokens at draw time");
  const { ctx, page, errors } = await H.newPage(browser, base, { width: 1280, height: 900 });
  await page.goto(base + "/dashboard/states-gallery/");
  await page.evaluate(() => {
    window.__cfg = [];
    window.Chart = class { constructor(c, cfg) { window.__cfg.push(cfg); } destroy() {} };
  });
  await page.addScriptTag({ url: base + "/assets/js/charts.js" });
  await page.addScriptTag({ url: base + "/assets/js/charts-forms.js" });
  const draw = () => page.evaluate(() => {
    window.__cfg = [];
    const mk = (id) => { const c = document.createElement("canvas"); c.id = id; c.width = 300; c.height = 150; document.body.appendChild(c); return c; };
    window.DefiCharts.scoreTrend(mk("t" + Math.random()), [{ month: "Jan", score: 700 }, { month: "Feb", score: 710 }]);
    window.DefiCharts.allocationDoughnut(mk("d" + Math.random()), { a: 0.5, b: 0.3, c: 0.2 });
    window.DefiCharts.targetVsActualBars(mk("b" + Math.random()), { a: 0.5, b: 0.5 }, { a: 0.4, b: null });
    const tok = (n) => getComputedStyle(document.documentElement).getPropertyValue("--tok-" + n).trim();
    const [line, dough, bars] = window.__cfg;
    return {
      got: {
        line: line.data.datasets[0].borderColor,
        grid: line.options.scales.x.grid.color,
        tick: line.options.scales.y.ticks.color,
        font: line.options.scales.x.ticks.font.family,
        areaIsGradient: typeof line.data.datasets[0].backgroundColor === "object",
        slices: dough.data.datasets[0].backgroundColor,
        sep: dough.data.datasets[0].borderColor,
        legend: dough.options.plugins.legend.labels.color,
        target: bars.data.datasets[0].backgroundColor,
        actual: bars.data.datasets[1].backgroundColor,
      },
      want: {
        line: tok("chart-line"), grid: tok("chart-grid"), tick: tok("chart-dim"), font: tok("font-sans"),
        slices: [1, 2, 3].map((i) => tok("chart-series-" + i)), sep: tok("chart-separator"), legend: tok("chart-text"),
        target: tok("chart-target"), actual: tok("chart-actual"),
      },
    };
  });
  const out = {};
  for (const theme of ["dark", "light"]) {
    if (theme === "light") await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
    const { got, want } = await draw();
    out[theme] = got;
    for (const k of Object.keys(want)) ok(`${theme}: chart ${k} is the token value`, JSON.stringify(got[k]) === JSON.stringify(want[k]) && !!want[k], { got: got[k], want: want[k] });
    ok(`${theme}: score area is a gradient built from tokens`, got.areaIsGradient);
    ok(`${theme}: line colour is the ${theme} value in tokens.json`, got.line === tokens.chart.line[theme], got.line);
  }
  ok("light and dark charts differ (the theme reaches the chart)", out.dark.line !== out.light.line && out.dark.legend !== out.light.legend);
  ok("no page errors", errors.length === 0, errors);
  await ctx.close();
}

async function aliases(browser, base) {
  console.log("\nstates gallery: aliases and status tokens resolve in both themes");
  for (const theme of ["dark", "light"]) {
    const { ctx, page } = await H.newPage(browser, base, { width: 1280, height: 900 });
    if (theme === "light") await page.addInitScript(LIGHT_INIT);
    await page.goto(base + "/dashboard/states-gallery/");
    const r = await page.evaluate(() => {
      const cs = (sel, prop) => { const e = document.querySelector(sel); return e ? getComputedStyle(e)[prop] : null; };
      const probe = (v) => { const d = document.createElement("i"); d.style.color = `var(${v})`; document.body.appendChild(d); const c = getComputedStyle(d).color; d.remove(); return c; };
      return {
        bg: getComputedStyle(document.body).backgroundColor,
        warn: cs(".defi-state-badge--warn", "color"),
        tokWarn: probe("--tok-status-warn"),
        legacy: probe("--defi-warn"), legacyText: probe("--defi-text"), tokText: probe("--tok-text"),
      };
    });
    ok(`${theme}: body background is the ${theme} --tok-bg`, r.bg === rgb(tokens.base.bg[theme]), r.bg);
    ok(`${theme}: --defi-warn alias equals --tok-status-warn`, r.legacy === r.tokWarn, r);
    ok(`${theme}: --defi-text alias equals --tok-text`, r.legacyText === r.tokText, r);
    if (r.warn) ok(`${theme}: warn badge uses the status token`, r.warn === rgb(tokens.groups.status.tokens.warn[theme]), r.warn);
    await ctx.close();
  }
}

async function research(browser, base) {
  for (const theme of ["dark", "light"]) for (const vp of [{ name: "1280px", width: 1280, height: 900 }, { name: "390px", width: 390, height: 844 }]) {
    for (const [what, url, ready] of [["index", "/research/", "#research-index tbody tr"], ["asset", `/research/asset/?id=${ASSET}`, "#ra-body h2, #ra-body table"]]) {
      console.log(`\n${theme} · ${vp.name} · research ${what}`);
      const { ctx, page, errors } = await H.newPage(browser, base, { width: vp.width, height: vp.height });
      if (theme === "light") await page.addInitScript(LIGHT_INIT);
      await page.goto(base + url);
      await page.waitForSelector(ready, { timeout: 10000 }).catch(() => {});
      const r = await page.evaluate(() => {
        const body = getComputedStyle(document.body);
        const pageEl = document.querySelector(".rs-page");
        const band = document.querySelector(".rs-band");
        return {
          sw: document.documentElement.scrollWidth, bg: body.backgroundColor,
          text: pageEl ? getComputedStyle(pageEl).color : body.color,
          band: band ? { cls: band.className, color: getComputedStyle(band).color, text: band.innerText, mark: getComputedStyle(band, "::before").content } : null,
        };
      });
      ok(`no horizontal scroll (${r.sw} <= ${vp.width})`, r.sw <= vp.width, r.sw);
      ok(`page background is the ${theme} --tok-bg`, r.bg === rgb(tokens.base.bg[theme]), r.bg);
      ok(`body text meets 4.5:1 on the page (${contrast(r.text, r.bg).toFixed(2)})`, contrast(r.text, r.bg) >= 4.5, r);
      if (r.band) {
        const k = /rs-band--(\w+)/.exec(r.band.cls)[1];
        ok(`severity band "${r.band.text}" uses --tok-severity-${k} (${theme})`, r.band.color === rgb(tokens.groups.severity.tokens[k][theme]), r.band);
        ok(`severity band carries a label and a mark, not colour alone`, /risk/i.test(r.band.text) && r.band.mark.replace(/"/g, "").trim().length > 0, r.band);
        ok(`severity band text meets 4.5:1 (${contrast(r.band.color, r.bg).toFixed(2)})`, contrast(r.band.color, r.bg) >= 4.5);
      } else if (what === "index") ok("index shows at least one severity band", false, "no .rs-band");
      ok("no page errors", errors.length === 0, errors);
      await ctx.close();
    }
  }
}

(async () => {
  H.requireBuilt("assets/css/tokens.css");
  const server = await H.serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  try {
    await charts(browser, base);
    await aliases(browser, base);
    await research(browser, base);
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${T.passed}/${T.passed + T.failed} passed`);
  process.exit(T.failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
