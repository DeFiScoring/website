#!/usr/bin/env node
// Chart text and table equivalents (#137) in a real Chromium, on the three
// template canvases: the wallet overview score trend (/dashboard/) and the two
// risk-profiler charts (/dashboard/risk-profiler/).
//
// Two runs per page:
//   - "chart drawn": a recording stand-in for Chart.js captures the datasets
//     each chart is given, and the table cells must equal them.
//   - "init fails": Chart.js is there but constructing the chart throws
//     (bad context, plugin error). Same outcome as blocked: canvas hidden,
//     table open, and the error never reaches the page.
//   - "library blocked": no Chart at all (the vendored file is refused). The canvas is hidden and the table is open.
//
// Not part of `npm test` (needs a built site and a browser). CI runs it in the
// tests.yml site build job. Locally: npm run build && node test/chart-tables-a11y.cjs
"use strict";

const { chromium } = require("playwright");
const H = require("./browser-harness.cjs");

// The page's own Chart.js file is always refused: a stand-in takes its place, or
// there is none. test/vendor-scripts-browser.cjs loads the real one.
async function newPage(...args) {
  const r = await H.newPage(...args);
  await r.ctx.route("**/assets/vendor/chart.js/**", (route) => route.abort());
  return r;
}

const T = H.counter();
const ok = T.check;
const WALLET = "0x1111111111111111111111111111111111111111";
const DAY = 86400e3;
const T0 = Date.parse("2026-11-26T00:00:00Z");
// Five snapshots; the fourth has no value and must not read as 0.
const HISTORY = [
  { computed_at: T0, score: 640, model: "2026.09" },
  { computed_at: T0 + DAY, score: 655, model: "2026.09" },
  { computed_at: T0 + 2 * DAY, score: 662, model: "2026.11" },
  { computed_at: T0 + 3 * DAY, score: null, model: "2026.11" },
  { computed_at: T0 + 4 * DAY, score: 701, model: "2026.11" },
];

function apiFor(history) { return function api(u, route) {
  const json = (body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
  const p = u.pathname;
  // Signed in: a signed-out answer makes dashboard.js clear the wallet and
  // hide the overview grid after it has rendered.
  if (p === "/api/auth/me") return json({ success: true, user: { id: 1, primary_wallet: WALLET }, subscription: { tier: "pro" } });
  if (p === "/api/wallets") return json({ success: true, wallets: [{ wallet_address: WALLET, is_primary: 1 }] });
  if (p === "/api/wallet-score") return json({ success: true, wallet: WALLET, scored: true, score: 701, factors: {}, coverage: 0.9 });
  if (p === "/api/portfolio") {
    return json({
      wallet: WALLET, total_value_usd: 3000, pricingStatus: "complete", unpricedCount: 0,
      // Two positions in protocols the target profiles know, and a fifth of the
      // value in one they do not: little enough for the risk page to compare.
      positions: [
        { name: "Aave", chain: "ethereum", value_usd: 1500, price_status: "priced", risk: 20 },
        { name: "Uniswap", chain: "base", value_usd: 900, price_status: "priced", risk: 40 },
        { name: "Unknown Farm", chain: "base", value_usd: 600, price_status: "priced", risk: 80 },
      ],
      chains: [{ chainName: "Ethereum", tokens: [{}] }, { chainName: "Base", tokens: [{}] }],
    });
  }
  if (p === "/api/quota" && history === "down") return json({ success: true, tier: "pro", status: "active", complete: false, quotas: { "ai.explain.day": { kind: "rolling", used: null, limit: 20, remaining: null, reset_at: null, status: "unknown", reason: "read_failed" } } });
  if (p === "/api/alerts") return json({ wallet: WALLET, items: [] });
  if (p === `/api/health-score/${WALLET}/history` && history === "down") return json({ success: false, error: "history_unavailable" }, 503);
  if (p === `/api/health-score/${WALLET}/history`) return json({ success: true, history, tier: "pro", days_applied: 365 });
  return json({ success: false, error: "stubbed" }, 404);
}; }
const api = apiFor(HISTORY);
// Daily snapshots with a 10-day hole between Nov 28 and Dec 8 (#534).
const HISTORY_GAP = [
  { computed_at: T0, score: 640, model: "2026.11" },
  { computed_at: T0 + DAY, score: 650, model: "2026.11" },
  { computed_at: T0 + 2 * DAY, score: 655, model: "2026.11" },
  { computed_at: T0 + 12 * DAY, score: 690, model: "2026.11" },
  { computed_at: T0 + 13 * DAY, score: 695, model: "2026.11" },
];

async function open(browser, base, urlPath, { fakeChart, vp, history }) {
  const { ctx, page, errors } = await newPage(browser, base, { ...vp, api: history ? apiFor(history) : api });
  await ctx.addInitScript(({ wallet, fake }) => {
    localStorage.setItem("defi.wallet", wallet);
    localStorage.setItem("defi_onboarding_state", JSON.stringify({ status: "skipped", step: 1 }));
    if (!fake) return;
    window.__charts = [];
    // Records what each chart was asked to plot; draws nothing.
    function Chart(target, cfg) {
      if (fake === "throw") throw new Error("stand-in: chart init failed");
      const canvas = target && target.canvas ? target.canvas : target;
      window.__charts.push({
        id: canvas && canvas.id,
        labels: (cfg.data && cfg.data.labels) || [],
        datasets: ((cfg.data && cfg.data.datasets) || []).map((d) => ({ label: d.label || null, data: d.data.slice() })),
      });
      this.destroy = function () {};
    }
    Chart.register = function () {};
    Object.defineProperty(window, "Chart", { value: Chart, writable: false, configurable: false });
  }, { wallet: WALLET, fake: fakeChart });
  await page.goto(base + urlPath);
  return { ctx, page, errors };
}

// Cell text by table, with missing values reported as the badge text.
const readTable = (page, canvasId) => page.evaluate((id) => {
  const host = document.querySelector(`[data-chart-table-for="${id}"]`);
  if (!host) return null;
  const t = host.querySelector("table");
  const btn = host.querySelector(".defi-chart-data__toggle");
  const canvas = document.getElementById(id);
  return {
    caption: t && t.caption ? t.caption.textContent : null,
    headers: t ? [...t.tHead.rows[0].cells].map((c) => ({ text: c.textContent.trim(), scope: c.getAttribute("scope") })) : [],
    rows: t ? [...t.tBodies[0].rows].map((r) => [...r.cells].map((c) => ({
      tag: c.tagName, text: c.textContent.trim(), value: c.getAttribute("data-value"), state: c.querySelector("[data-state]")?.dataset.state || null,
    }))) : [],
    summary: host.querySelector(".defi-chart-data__summary")?.textContent || "",
    expanded: btn && btn.getAttribute("aria-expanded"),
    controls: btn && btn.getAttribute("aria-controls"),
    panelHidden: host.querySelector(".defi-chart-data__panel")?.hidden,
    canvasRole: canvas.getAttribute("role"), canvasLabel: canvas.getAttribute("aria-label"),
    canvasDescribedBy: canvas.getAttribute("aria-describedby"),
    canvasShown: canvas.offsetParent !== null && getComputedStyle(canvas).display !== "none",
  };
}, canvasId);

async function waitTable(page, id) {
  await page.waitForSelector(`[data-chart-table-for="${id}"] table`, { state: "attached", timeout: 10000 });
}

async function trend(browser, base, vp) {
  // Chart drawn.
  let { ctx, page, errors } = await open(browser, base, "/dashboard/", { fakeChart: true, vp });
  await waitTable(page, "score-trend");
  await page.waitForFunction(() => window.__charts && window.__charts.some((c) => c.id === "score-trend"), null, { timeout: 10000 });
  let t = await readTable(page, "score-trend");
  const plotted = await page.evaluate(() => window.__charts.filter((c) => c.id === "score-trend").pop().datasets[0].data);
  ok(`${vp.name} trend: 5 body rows for 5 snapshots`, t.rows.length === 5, t.rows.length);
  const cellValues = t.rows.map((r) => (r[1].value == null ? null : Number(r[1].value)));
  ok(`${vp.name} trend: table values equal the plotted dataset`, JSON.stringify(cellValues) === JSON.stringify(plotted), { cellValues, plotted });
  ok(`${vp.name} trend: caption carries units and as-of`, /score, 300–850/.test(t.caption) && /as of 2026-11-30 00:00 UTC/.test(t.caption), t.caption);
  ok(`${vp.name} trend: row headers on the date, column headers scoped`,
    t.rows.every((r) => r[0].tag === "TH") && t.headers.every((h) => h.scope === "col"), t.headers);
  const missing = t.rows[3][1];
  ok(`${vp.name} trend: the missing snapshot is a labelled status, not 0`,
    missing.state === "unavailable" && !/\b0\b/.test(missing.text), missing);
  ok(`${vp.name} trend: canvas is role=img with a name and the summary as description`,
    t.canvasRole === "img" && t.canvasLabel === "Score trend" && t.canvasDescribedBy === "score-trend-summary", t);
  ok(`${vp.name} trend: summary states range and gaps`, /5 snapshots/.test(t.summary) && /lowest 640, highest 701/.test(t.summary) && /1 snapshot has no value/.test(t.summary), t.summary);
  ok(`${vp.name} trend: disclosure starts closed when the chart is drawn`, t.expanded === "false" && t.panelHidden === true, t);

  // Keyboard: reach the toggle by Tab, operate it with Enter, focus is visible.
  const btn = page.locator('[data-chart-table-for="score-trend"] .defi-chart-data__toggle');
  await btn.focus();
  const outline = await btn.evaluate((b) => { const s = getComputedStyle(b); return s.outlineStyle !== "none" && parseFloat(s.outlineWidth) > 0; });
  ok(`${vp.name} trend: View data has a visible focus indicator`, outline);
  await page.keyboard.press("Enter");
  t = await readTable(page, "score-trend");
  ok(`${vp.name} trend: Enter expands, aria-expanded announces it`, t.expanded === "true" && t.panelHidden === false, t);
  ok(`${vp.name} trend: toggle controls the panel`, t.controls === "score-trend-data");
  await page.keyboard.press("Space");
  t = await readTable(page, "score-trend");
  ok(`${vp.name} trend: Space collapses`, t.expanded === "false" && t.panelHidden === true);
  const overflow = await H.horizontalOverflow(page);
  ok(`${vp.name} trend: no horizontal scrolling`, overflow <= 0, `${overflow}px`);
  ok(`${vp.name} trend: no page errors`, errors.length === 0, errors);
  await ctx.close();

  // Library blocked.
  ({ ctx, page, errors } = await open(browser, base, "/dashboard/", { fakeChart: false, vp }));
  await waitTable(page, "score-trend");
  await page.waitForFunction(() => document.querySelectorAll('[data-chart-table-for="score-trend"] tbody tr').length === 5, null, { timeout: 10000 });
  t = await readTable(page, "score-trend");
  ok(`${vp.name} trend, no Chart.js: canvas hidden, table open with all 5 rows`,
    !t.canvasShown && t.expanded === "true" && !t.panelHidden && t.rows.length === 5, t);
  await ctx.close();

  // Chart init fails (N32).
  ({ ctx, page, errors } = await open(browser, base, "/dashboard/", { fakeChart: "throw", vp }));
  await waitTable(page, "score-trend");
  await page.waitForFunction(() => document.querySelectorAll('[data-chart-table-for="score-trend"] tbody tr').length === 5, null, { timeout: 10000 });
  await page.waitForTimeout(300);
  t = await readTable(page, "score-trend");
  const note = await page.$eval("#score-trend-note", (n) => (n.style.display === "none" ? "" : n.textContent)).catch(() => "");
  ok(`${vp.name} trend, chart init fails: canvas hidden, table open with all 5 rows, note says why`,
    !t.canvasShown && t.expanded === "true" && !t.panelHidden && t.rows.length === 5 && /could not be drawn/.test(note), { t, note });
  ok(`${vp.name} trend, chart init fails: no uncaught page error`, errors.length === 0, errors);
  await ctx.close();
}

// A stretch of days with no snapshot is a break in the line and a row of its
// own, never one ordinary step between two points (#534).
async function timeGap(browser, base, vp) {
  const { ctx, page, errors } = await open(browser, base, "/dashboard/", { fakeChart: true, vp, history: HISTORY_GAP });
  await waitTable(page, "score-trend");
  await page.waitForFunction(() => window.__charts && window.__charts.some((c) => c.id === "score-trend"), null, { timeout: 10000 });
  const t = await readTable(page, "score-trend");
  const chart = await page.evaluate(() => window.__charts.filter((c) => c.id === "score-trend").pop());
  const plotted = chart.datasets[0].data;
  ok(`${vp.name} time gap: the chart plots a null between Nov 28 and Dec 8, not a bridged line`,
    plotted.length === 6 && plotted[3] === null && plotted[2] === 655 && plotted[4] === 690, plotted);
  ok(`${vp.name} time gap: the x label says no snapshot and how long`, /no snapshot \(10 days\)/.test(chart.labels[3]), chart.labels);
  ok(`${vp.name} time gap: the table has the gap as its own row, in order, with no score`,
    t.rows.length === 6 && /No snapshot, 2026-11-28 to 2026-12-08/.test(t.rows[3][0].text) && t.rows[3][1].value == null && !/\b0\b/.test(t.rows[3][1].text), t.rows[3]);
  const cellValues = t.rows.map((r) => (r[1].value == null ? null : Number(r[1].value)));
  ok(`${vp.name} time gap: table values equal the plotted dataset`, JSON.stringify(cellValues) === JSON.stringify(plotted), { cellValues, plotted });
  ok(`${vp.name} time gap: the summary counts 5 snapshots and names the 10-day interval`,
    /^5 snapshots/.test(t.summary) && /1 stretch with no snapshot, the longest 10 days/.test(t.summary), t.summary);
  ok(`${vp.name} time gap: no page errors`, errors.length === 0, errors);
  await ctx.close();
}

async function risk(browser, base, vp) {
  let { ctx, page, errors } = await open(browser, base, "/dashboard/risk-profiler/", { fakeChart: true, vp });
  const run = page.locator("#risk-run-btn");
  await run.waitFor({ state: "attached", timeout: 10000 });
  if (!(await page.$('[data-chart-table-for="risk-bars-chart"] table'))) await run.click();
  await waitTable(page, "risk-target-chart");
  await waitTable(page, "risk-bars-chart");
  await page.waitForFunction(() => window.__charts && window.__charts.some((c) => c.id === "risk-bars-chart"), null, { timeout: 10000 });
  const charts = await page.evaluate(() => window.__charts);
  const dough = charts.filter((c) => c.id === "risk-target-chart").pop();
  const bars = charts.filter((c) => c.id === "risk-bars-chart").pop();
  const tt = await readTable(page, "risk-target-chart");
  const bt = await readTable(page, "risk-bars-chart");
  ok(`${vp.name} target allocation: one row per plotted slice`, tt.rows.length === dough.labels.length && tt.rows.length > 0, { rows: tt.rows.length, labels: dough.labels });
  ok(`${vp.name} target allocation: table values equal the plotted slices`,
    JSON.stringify(tt.rows.map((r) => Number(r[1].value))) === JSON.stringify(dough.datasets[0].data), { t: tt.rows.map((r) => r[1].value), c: dough.datasets[0].data });
  ok(`${vp.name} target allocation: caption carries % unit and as-of`, /% of portfolio/.test(tt.caption) && /as of \d{4}-\d\d-\d\d \d\d:\d\d UTC/.test(tt.caption), tt.caption);
  const tCol = bt.rows.map((r) => Number(r[1].value)), aCol = bt.rows.map((r) => (r[2].value == null ? null : Number(r[2].value)));
  ok(`${vp.name} target vs actual: Target column equals the Target dataset`, JSON.stringify(tCol) === JSON.stringify(bars.datasets[0].data), { tCol, d: bars.datasets[0].data });
  ok(`${vp.name} target vs actual: Actual column equals the Actual dataset`, JSON.stringify(aCol) === JSON.stringify(bars.datasets[1].data), { aCol, d: bars.datasets[1].data });
  ok(`${vp.name} risk: both canvases named and described`,
    tt.canvasRole === "img" && bt.canvasRole === "img" && tt.canvasDescribedBy === "risk-target-chart-summary" && bt.canvasDescribedBy === "risk-bars-chart-summary");
  ok(`${vp.name} target vs actual: summary names the largest gap`, /Largest gap:/.test(bt.summary), bt.summary);
  const row = (label) => (bt.rows.find((r) => r[0].text === label) || []).slice(1).map((c) => Number(c.value)).join();
  ok(`${vp.name} target vs actual: value without a known class is a row of its own, not long tail`, row("Not classified") === "0,20,20" && row("Long tail") === "10,0,-10" && row("Blue-chip lending") === "40,50,10", bt.rows.map((r) => r.map((c) => c.value ?? c.text)));
  ok(`${vp.name} risk: no page errors`, errors.length === 0, errors);
  await ctx.close();

  ({ ctx, page, errors } = await open(browser, base, "/dashboard/risk-profiler/", { fakeChart: false, vp }));
  await page.locator("#risk-run-btn").waitFor({ state: "attached", timeout: 10000 });
  if (!(await page.$('[data-chart-table-for="risk-bars-chart"] table'))) await page.locator("#risk-run-btn").click();
  await waitTable(page, "risk-bars-chart");
  const t1 = await readTable(page, "risk-target-chart"), t2 = await readTable(page, "risk-bars-chart");
  ok(`${vp.name} risk, no Chart.js: both canvases hidden, both tables open with rows`,
    !t1.canvasShown && !t2.canvasShown && t1.expanded === "true" && t2.expanded === "true" && t1.rows.length > 0 && t2.rows.length > 0, { t1, t2 });
  await ctx.close();

  // Chart init fails (N32).
  ({ ctx, page, errors } = await open(browser, base, "/dashboard/risk-profiler/", { fakeChart: "throw", vp }));
  await page.locator("#risk-run-btn").waitFor({ state: "attached", timeout: 10000 });
  if (!(await page.$('[data-chart-table-for="risk-bars-chart"] table'))) await page.locator("#risk-run-btn").click();
  await waitTable(page, "risk-bars-chart");
  await page.waitForTimeout(300);
  const f1 = await readTable(page, "risk-target-chart"), f2 = await readTable(page, "risk-bars-chart");
  ok(`${vp.name} risk, chart init fails: both canvases hidden, both tables open with rows`,
    !f1.canvasShown && !f2.canvasShown && f1.expanded === "true" && f2.expanded === "true" && f1.rows.length > 0 && f2.rows.length > 0, { f1, f2 });
  ok(`${vp.name} risk, chart init fails: the heatmap (drawn without Chart.js) still renders`, (await page.$$eval("#risk-heatmap *", (n) => n.length)) > 0);
  ok(`${vp.name} risk, chart init fails: no uncaught page error`, errors.length === 0, errors);
  await ctx.close();
}

// #137: the S38 route sweep identified two script-injected canvases still
// missing alternatives. Exercise the actual signed-out sample route (no
// wallet or auth fixture), with and without the chart library.
async function portfolio(browser, base, vp) {
  const ids = ["portfolio-diversification-chart", "portfolio-correlation-chart"];
  for (const mode of ["drawn", "blocked", "throw"]) {
    const { ctx, page, errors } = await newPage(browser, base, vp);
    try {
      await ctx.addInitScript((mode) => {
        localStorage.setItem("defi_onboarding_state", JSON.stringify({ status: "skipped", step: 1 }));
        if (mode === "blocked") return;
        window.__portfolioCharts = {};
        window.Chart = function (target, config) {
          if (mode === "throw") throw new Error("stand-in: chart init failed");
          const canvas = target.canvas || target;
          window.__portfolioCharts[canvas.id] = { labels: config.data.labels, values: config.data.datasets[0].data };
          this.destroy = function () {};
        };
        window.Chart.register = function () {};
      }, mode);
      await page.goto(base + "/dashboard/portfolio-rwa-exposure/");
      for (const id of ids) {
        await waitTable(page, id);
        const t = await readTable(page, id);
        ok(`${vp.name} portfolio ${mode} ${id}: named, described, native table with five sample rows`,
          t.canvasRole === "img" && t.canvasLabel && t.canvasDescribedBy === id + "-summary" &&
          t.rows.length === 5 && t.rows.every((r) => r[0].tag === "TH") &&
          t.headers.every((h) => h.scope === "col") && /Sample data, not your wallet/.test(t.summary), t);
        ok(`${vp.name} portfolio ${mode} ${id}: caption has units and does not invent a date`,
          (id.includes("diversification") ? /USD/.test(t.caption) : /coefficient/.test(t.caption)) &&
          /date unavailable/.test(t.caption), t.caption);
        if (mode === "drawn") {
          const plotted = await page.evaluate((id) => window.__portfolioCharts[id], id);
          ok(`${vp.name} portfolio ${id}: exact plotted labels and values match the table`,
            JSON.stringify(t.rows.map((r) => r[0].value)) === JSON.stringify(plotted.labels) &&
            JSON.stringify(t.rows.map((r) => Number(r[1].value))) === JSON.stringify(plotted.values), { t, plotted });
          const btn = page.locator(`[data-chart-table-for="${id}"] .defi-chart-data__toggle`);
          ok(`${vp.name} portfolio ${id}: initially collapsed`, t.expanded === "false" && t.panelHidden);
          // Focus via Tab, not a click (focus-visible should be active).
          await btn.focus();
          await page.keyboard.press("Shift+Tab");
          await page.keyboard.press("Tab");
          const focus = await btn.evaluate((el) => ({
            active: document.activeElement === el,
            outlined: getComputedStyle(el).outlineStyle !== "none" && parseFloat(getComputedStyle(el).outlineWidth) > 0,
          }));
          ok(`${vp.name} portfolio ${id}: keyboard focus visible`, focus.active && focus.outlined, focus);
          await page.keyboard.press("Enter");
          const expanded = await readTable(page, id);
          ok(`${vp.name} portfolio ${id}: Enter opens and announces disclosure`, expanded.expanded === "true" && !expanded.panelHidden);
          const bounds = await page.locator(`[data-chart-table-for="${id}"]`).evaluate((el) => {
            const card = el.closest(".defi-card");
            return { host: el.getBoundingClientRect().right, card: card.getBoundingClientRect().right };
          });
          ok(`${vp.name} portfolio ${id}: table region contained in card`, bounds.host <= bounds.card + 1, bounds);
          await page.keyboard.press("Space");
          ok(`${vp.name} portfolio ${id}: Space closes disclosure`, (await readTable(page, id)).panelHidden);
        } else {
          ok(`${vp.name} portfolio ${mode} ${id}: hidden canvas, expanded table`,
            !t.canvasShown && t.expanded === "true" && !t.panelHidden, t);
        }
      }
      ok(`${vp.name} portfolio ${mode}: no uncaught page errors`, errors.length === 0, errors);
    } finally { await ctx.close(); }
  }
}

// Every canvas on these pages has an accessible name (acceptance 3).
async function allNamed(browser, base, vp) {
  for (const p of ["/dashboard/", "/dashboard/risk-profiler/"]) {
    const { ctx, page } = await open(browser, base, p, { fakeChart: true, vp });
    await page.waitForSelector("[data-chart-table-for]", { state: "attached", timeout: 10000 }).catch(() => {});
    if (p.includes("risk") && !(await page.$('[data-chart-table-for="risk-bars-chart"]'))) await page.locator("#risk-run-btn").click();
    await page.waitForTimeout(300);
    const unnamed = await page.evaluate(() => [...document.querySelectorAll("canvas")]
      .filter((c) => !c.classList.contains("defi-ob-confetti"))
      .filter((c) => !(c.getAttribute("aria-label") || c.getAttribute("aria-labelledby")) || !c.getAttribute("aria-describedby"))
      .map((c) => c.id || c.className));
    ok(`${vp.name} ${p}: no canvas lacks an accessible name and summary`, unnamed.length === 0, unnamed);
    await ctx.close();
  }
}

// The RWA research charts (#137, #534). Curated records are withdrawn until
// they carry a date and a source, so the test adds a dated synthetic one.
const RESEARCH = [
  ["custody-por", "DefiCustodyPoR", ["custody-metrics-chart", "custody-history-chart"]],
  ["issuer-due-diligence", "DefiIssuerDD", ["issuer-trend-chart"]],
  ["legal-compliance", "DefiLegalCompliance", ["legal-heatmap", "legal-trend"]],
  ["liquidity-redemption", "DefiLiquidityRedemption", ["liquidity-onchain-chart", "liquidity-redemption-chart"]],
  ["oracle-integrity", "DefiOracleIntegrity", ["oracle-failures-chart", "oracle-freshness-chart"]],
  ["yield-risk-adjusted", "DefiYieldRiskAdjusted", ["yield-stress-chart", "yield-history-chart", "yield-correlation-chart"]],
  ["rwa-asset-score", null, ["rwa-market-chart"]],
];
const RECORDER = (mode) => {
  localStorage.setItem("defi_onboarding_state", JSON.stringify({ status: "skipped", step: 1 }));
  window.addEventListener("defi:rwa:issuer", () => { window.__issuerAnnounced = true; });
  if (mode === "blocked") return;
  window.__charts = {};
  window.Chart = function (target, config) {
    if (mode === "throw") throw new Error("stand-in: chart init failed");
    const canvas = target.canvas || target;
    window.__charts[canvas.id] = { type: config.type, labels: config.data.labels, scales: Object.keys((config.options || {}).scales || {}),
      skipLabels: (((config.options || {}).scales || {}).x || {}).ticks?.autoSkip,
      datasets: config.data.datasets.map((d) => ({ label: d.label, data: d.data, spanGaps: d.spanGaps, dash: d.borderDash })) };
    this.destroy = function () {};
  };
  window.Chart.register = function () {};
};
// What the chart shows at each position, whichever dataset (observed or stale) holds it.
const shown = (c, i) => c.datasets.map((d) => d.data[i]).find((v) => v != null) ?? null;
const labelLine = (page, id) => page.locator(`[data-chart-table-for="${id}"] .defi-chart-data__labels`).textContent();

async function research(browser, base, vp, [slug, api, ids], mode) {
  const { ctx, page, errors } = await newPage(browser, base, vp);
  const at = `${vp.name} ${slug} ${mode}`;
  try {
    await ctx.addInitScript(RECORDER, mode);
    if (!api) await page.route("**/api.llama.fi/**", (r) => r.fulfill({ status: 200, contentType: "application/json", headers: { "access-control-allow-origin": "*" },
      body: JSON.stringify([{ name: "Fixture A", slug: "a", category: "RWA", tvl: 5e8 }, { name: "Fixture B", slug: "b", category: "RWA", tvl: 2e8 }, { name: "Fixture C", slug: "c", category: "RWA" }]) }));
    await page.goto(`${base}/dashboard/${slug}/`);
    const load = (review_by) => page.evaluate(async ([api, review_by]) => {
      const m = window[api], first = Object.values(m.records)[0];
      m.records["Fixture Issuer"] = Object.assign({}, first, { as_of: "2026-10-01", review_by, source: "fixture://research" });
      await m.setIssuer("Fixture Issuer");
    }, [api, review_by]);
    if (api) {
      // The asset-score module on the same page announces "no issuer" once its
      // feed settles, which clears this one by design. Choose after that.
      await page.waitForFunction(() => window.__issuerAnnounced, null, { timeout: 10000 });
      await load("2099-01-01");
    }
    for (const id of ids) {
      await waitTable(page, id);
      const t = await readTable(page, id), line = await labelLine(page, id);
      ok(`${at} ${id}: named, described, native table`, t.canvasRole === "img" && t.canvasLabel && t.canvasDescribedBy === id + "-summary" && t.rows.length > 0 &&
        t.rows.every((r) => r[0].tag === "TH") && t.headers.every((h) => h.scope === "col") && t.summary, t);
      ok(`${at} ${id}: unit, period, source and as-of are stated`, /Unit: .+ · Period: .+ · Source: .+ · As of: .+/.test(line) && !/not stated/.test(line) &&
        (!api || /Source: fixture:\/\/research · As of: 2026-10-01$/.test(line)), line);
      if (mode === "drawn") {
        const c = await page.evaluate((id) => window.__charts[id], id);
        ok(`${at} ${id}: table equals the plotted labels and values`, c && JSON.stringify(t.rows.map((r) => r[0].value)) === JSON.stringify(c.labels) &&
          t.rows.every((r, i) => Number(r[1].value) === shown(c, i)), { t: t.rows, c });
        ok(`${at} ${id}: a bar never loses its label`, c && (c.type !== "bar" || c.skipLabels === false), c);
        const btn = page.locator(`[data-chart-table-for="${id}"] .defi-chart-data__toggle`);
        ok(`${at} ${id}: the disclosure is styled`, (await btn.evaluate((b) => getComputedStyle(b).borderRadius)) === "6px");
        ok(`${at} ${id}: one value axis`, c && c.scales.length === 2, c && c.scales);
        ok(`${at} ${id}: canvas shown, table closed`, t.canvasShown && t.panelHidden, t);
      } else {
        ok(`${at} ${id}: canvas hidden, table open`, !t.canvasShown && t.expanded === "true" && !t.panelHidden, t);
      }
    }
    if (mode === "drawn") {
      ok(`${at}: no horizontal scrolling`, (await H.horizontalOverflow(page)) <= 0);
      if (api) {
        // Refresh draws the record anew, its button included.
        const refresh = page.getByRole("button", { name: "Refresh", exact: true });
        await refresh.evaluate((b) => { b.dataset.old = "1"; b.focus(); });
        for (const press of ["first", "second"]) {
          await page.keyboard.press("Enter");
          await page.waitForFunction(() => !document.querySelector("[data-old]"), null, { timeout: 5000 }).catch(() => {});
          await page.waitForTimeout(50);
          const now = await page.evaluate(() => { const a = document.activeElement, old = !!document.querySelector("[data-old]"); if (a.id) a.dataset.old = "1"; return { old, id: a.id, text: a.textContent.trim() }; });
          ok(`${at}: Refresh by keyboard, ${press} press: a new button, and it has the focus`, !now.old && /-refresh-btn$/.test(now.id) && now.text === "Refresh", now);
        }
        ok(`${at}: Refresh is announced`, await page.waitForFunction(() => / is shown\.$/.test([...document.querySelectorAll("[data-defi-live]")].map((e) => e.textContent).join("|")), null, { timeout: 3000 }).then(() => true, () => false));
        await load("2026-10-02");
        const t = await readTable(page, ids[0]);
        const c = await page.evaluate((id) => window.__charts[id], ids[0]);
        ok(`${at}: a record past its review date is dashed and marked stale`, /are stale/.test(t.summary) && t.rows.every((r) => r[r.length - 1].text === "Stale") &&
          c.datasets.length === 1 && / \(stale\)$/.test(c.datasets[0].label) && c.datasets[0].dash.length > 0, { t, c });
      }
    }
    ok(`${at}: no uncaught page errors`, errors.length === 0, errors);
  } finally { await ctx.close(); }
}

// Each form drawn by DefiCharts.series, with a gap and a stale tail.
async function gallery(browser, base, vp) {
  const { ctx, page, errors } = await newPage(browser, base, vp);
  try {
    await ctx.addInitScript(RECORDER, "drawn");
    await page.goto(base + "/dashboard/custody-por/");
    await page.waitForFunction(() => window.DefiCharts && window.DefiChartTable);
    await page.evaluate(() => {
      const host = document.getElementById("custody-por-container");
      host.innerHTML = ["line", "bar"].map((f) => `<div class="defi-card"><div style="height:200px"><canvas id="g-${f}"></canvas></div></div>`).join("");
      for (const form of ["line", "bar"]) window.DefiCharts.series(document.getElementById("g-" + form), {
        entry: "trend", form, title: "Synthetic " + form, unit: "units", period: "6 points", source: "synthetic", asOf: "2026-10-01",
        labels: ["a", "b", "c", "d", "e", "f"], series: [{ label: "S", data: [3, 0, null, 5, 6, 7] }], staleFrom: 4 });
    });
    for (const form of ["line", "bar"]) {
      const id = "g-" + form, t = await readTable(page, id), c = await page.evaluate((id) => window.__charts[id], id);
      ok(`${vp.name} gallery ${form}: the gap is null in the chart, never zero, and never bridged`,
        JSON.stringify(c.datasets[0].data) === "[3,0,null,5,null,null]" && (form === "bar" || c.datasets[0].spanGaps === false), c);
      ok(`${vp.name} gallery ${form}: the stale tail is its own dashed dataset`, JSON.stringify(c.datasets[1].data) === "[null,null,null,null,6,7]" && c.datasets[1].dash.length > 0, c);
      ok(`${vp.name} gallery ${form}: the table marks the gap and the stale rows, and keeps the observed zero`,
        t.rows[2][1].state === "unavailable" && t.rows[1][1].text === "0" && t.rows.map((r) => r[2].text).join() === "Observed,Observed,Observed,Observed,Stale,Stale", t.rows);
      ok(`${vp.name} gallery ${form}: the summary names the gap and the stale points`, /1 point has no value, shown as a gap/.test(t.summary) && /2 of 6 points are stale/.test(t.summary), t.summary);
    }
    ok(`${vp.name} gallery: no page errors`, errors.length === 0, errors);
  } finally { await ctx.close(); }
}

// The score page draws its trend as SVG; a missing score is a break, not a 0.
async function scorePage(browser, base, vp) {
  const { ctx, page, errors } = await open(browser, base, "/dashboard/score/", { fakeChart: false, vp });
  try {
    await page.waitForSelector('[data-chart-table-for="score-trend"] table', { state: "attached", timeout: 10000 });
    const t = await readTable(page, "score-trend");
    const lines = await page.$$eval("#score-trend polyline", (n) => n.map((p) => p.getAttribute("points").trim().split(/\s+/).length));
    ok(`${vp.name} score page: the line breaks at the snapshot with no score`, JSON.stringify(lines) === "[3,2]", lines);
    ok(`${vp.name} score page: five rows, the missing score is a status`, t.rows.length === 5 && t.rows[3][1].state === "unavailable" && /1 with no score, shown as a gap/.test(t.summary), t);
    ok(`${vp.name} score page: labels stated`, /Period: 2026-11-26 to 2026-11-30 · Source: DeFiScoring snapshots/.test(await labelLine(page, "score-trend")));
    ok(`${vp.name} score page: no page errors`, errors.length === 0, errors);
  } finally { await ctx.close(); }
}

// A history that could not be read is not "no snapshots yet".
async function historyDown(browser, base, vp) {
  for (const [history, want, not] of [["down", /could not be read/, /^No score history yet\. Each complete score of this wallet adds a point here\.$/], [[], /^No score history yet\. Each complete score of this wallet adds a point here\.$/, /could not be read/]]) {
    const { ctx, page, errors } = await open(browser, base, "/dashboard/", { fakeChart: true, vp, history });
    try {
      await page.waitForFunction(() => document.getElementById("score-trend-note")?.style.display === "" && document.getElementById("score-trend-note").textContent.trim().length > 20, null, { timeout: 10000 });
      const text = await page.$eval("#score-trend-note", (n) => n.textContent);
      ok(`${vp.name} home: a history that ${history === "down" ? "could not be read says so" : "is empty says it will appear"}`, want.test(text) && !not.test(text) && errors.length === 0, [text, errors]);
      if (history === "down") {
        ok(`${vp.name} home: it does not point at the empty table`, /Your score above does not depend on it\./.test(text) && !/the table has the same values/.test(text), text);
        // The same visit has a usage count that the service could not read.
        const asked = await page.waitForFunction(() => performance.getEntriesByName(location.origin + "/api/quota").length > 0, null, { timeout: 5000 }).then(() => true, () => false);
        await page.waitForTimeout(200);
        const bar = await page.evaluate(() => { const w = document.getElementById("defi-quota-widget"); return w.getClientRects().length ? w.innerText : ""; });
        ok(`${vp.name} home: an unread usage count is not shown as none used`, asked && bar === "", [bar, asked]);
      }
    } finally { await ctx.close(); }
  }
}

// Run up to n page checks at a time.
async function pool(n, jobs) {
  const queue = jobs.slice();
  await Promise.all(Array.from({ length: n }, async () => { while (queue.length) await queue.shift()(); }));
}

(async () => {
  H.requireBuilt("dashboard/index.html");
  const server = await H.serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(H.chromiumLaunchOptions());
  try {
    for (const vp of [{ name: "1280px", width: 1280, height: 900 }, { name: "390px", width: 390, height: 844 }]) {
      console.log(`\n${vp.name}`);
      await trend(browser, base, vp);
      await timeGap(browser, base, vp);
      await historyDown(browser, base, vp);
      await risk(browser, base, vp);
      await allNamed(browser, base, vp);
      await portfolio(browser, base, vp);
    }
    const sizes = [{ name: "1280px", width: 1280, height: 900 }, { name: "390px", width: 390, height: 844 }];
    await pool(3, sizes.flatMap((vp) => [
      ...RESEARCH.flatMap((r) => ["drawn", "blocked", "throw"].map((mode) => () => research(browser, base, vp, r, mode))),
      () => gallery(browser, base, vp), () => scorePage(browser, base, vp),
    ]));
    // 1280px desktop at 200% browser zoom has a 640 CSS-pixel viewport.
    await portfolio(browser, base, { name: "200% effective zoom", width: 640, height: 450 });
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${T.passed}/${T.passed + T.failed} passed`);
  process.exit(T.failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
