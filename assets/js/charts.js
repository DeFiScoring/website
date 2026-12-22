/* DeFi Scoring – charts.js
 *
 * The chart core: colours from the design tokens, the only `new Chart` call on
 * the site (#534), and drawing with the table attached first (#137). Every
 * chart names an entry of docs/chart-catalogue.md; test/canvas-inventory.mjs
 * fails on one constructed elsewhere or naming no entry. The ready-made forms
 * are in charts-forms.js, so a page that needs only the core stays light (#537).
 *
 * Requires Chart.js v4 (global `Chart`) to draw, and chart-table.js.
 *
 *   DefiCharts.construct(canvas, entry, config)  Chart.js instance (throws if it cannot draw)
 *   DefiCharts.draw(canvas, { entry, spec, config, canDraw })  table first, then the chart
 *   DefiCharts.theme()  chart colours and font
 */
(function () {
  // Colours and the font family come from design tokens (#533,
  // assets/css/tokens.css), read at draw time so a chart drawn after the theme
  // changes uses that theme. No colour literal lives here: if the token sheet
  // is missing, tok() returns undefined and Chart.js falls back to its defaults.
  function tok(name) {
    if (typeof document === "undefined" || !window.getComputedStyle) return undefined;
    const v = getComputedStyle(document.documentElement).getPropertyValue("--tok-" + name).trim();
    return v || undefined;
  }
  function theme() {
    return {
      font: tok("font-sans"),
      text: tok("chart-text"), dim: tok("chart-dim"), grid: tok("chart-grid"),
      line: tok("chart-line"), areaTop: tok("chart-area-top"), areaBottom: tok("chart-area-bottom"),
      target: tok("chart-target"), actual: tok("chart-actual"), separator: tok("chart-separator"),
      series: [1, 2, 3, 4, 5, 6].map((i) => tok("chart-series-" + i)).filter(Boolean),
    };
  }

  function destroyExisting(canvas) {
    if (canvas && canvas._defiChart) {
      try { canvas._defiChart.destroy(); } catch (e) { /* ignore */ }
      canvas._defiChart = null;
    }
  }

  function construct(canvas, entry, config) {
    if (!entry) throw new Error("chart has no catalogue entry (docs/chart-catalogue.md)");
    destroyExisting(canvas);
    canvas._defiChart = new window.Chart(canvas, config);
    if (canvas.dataset) canvas.dataset.chartEntry = entry;
    return canvas._defiChart;
  }

  // The table is attached before Chart.js is tried, so a blocked library, a
  // failed init or nothing to plot leaves the data, not an empty box.
  function draw(canvas, opts) {
    if (!canvas) return null;
    const tables = window.DefiChartTable;
    const wrap = canvas.parentElement;
    const sized = wrap && (!wrap.children || wrap.children.length === 1);
    destroyExisting(canvas);
    if (canvas.style) canvas.style.display = "";
    if (sized) wrap.style.display = "";
    if (tables) tables.attach(canvas, Object.assign({ entry: opts.entry }, opts.spec));
    if (opts.canDraw !== false && typeof window.Chart !== "undefined") {
      try { return construct(canvas, opts.entry, opts.config); }
      catch (err) { console.warn("[charts] " + canvas.id + " could not be drawn:", err); }
    }
    if (tables) tables.fallback(canvas);
    if (sized) wrap.style.display = "none";
    return null;
  }

  window.DefiCharts = { construct, draw, theme };
})();
