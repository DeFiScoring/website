/* DeFi Scoring – charts.js
 *
 * Chart.js helpers and the canvas-based risk heatmap renderer used on
 * the Portfolio and Risk Profiler pages. All functions are pure: they
 * take data + a target element and return the created instance.
 *
 * Requires: Chart.js v4 (loaded globally as `Chart` from CDN).
 *
 * Public API:
 *   DefiCharts.scoreTrend(canvas, history)
 *   DefiCharts.allocationDoughnut(canvas, weights, opts)
 *   DefiCharts.targetVsActualBars(canvas, target, actual)
 *   DefiCharts.heatmap(container, positions, { currency })  (#73: the response `fiat`)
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

  function ensureChart() {
    if (typeof window.Chart === "undefined") {
      console.error("Chart.js is not loaded. Include the CDN script before charts.js.");
      return false;
    }
    return true;
  }

  function destroyExisting(canvas) {
    if (canvas && canvas._defiChart) {
      try { canvas._defiChart.destroy(); } catch (e) { /* ignore */ }
      canvas._defiChart = null;
    }
  }

  function scoreTrend(canvas, history) {
    if (!ensureChart() || !canvas) return null;
    destroyExisting(canvas);
    const labels = history.map((h) => h.month);
    const data = history.map((h) => h.score);
    const T = theme();
    const ctx = canvas.getContext("2d");
    let grad = T.areaTop;
    if (T.areaTop && T.areaBottom) {
      grad = ctx.createLinearGradient(0, 0, 0, canvas.clientHeight || 280);
      grad.addColorStop(0, T.areaTop);
      grad.addColorStop(1, T.areaBottom);
    }
    const chart = new Chart(ctx, {
      type: "line",
      data: { labels, datasets: [{
        label: "Score", data,
        borderColor: T.line, backgroundColor: grad,
        tension: 0.35, fill: true, pointRadius: 3, pointHoverRadius: 5,
      }] },
      options: {
        responsive: true, maintainAspectRatio: false,
        plugins: { legend: { display: false } },
        scales: {
          x: { grid: { color: T.grid }, ticks: { color: T.dim, font: { family: T.font } } },
          y: { suggestedMin: 300, suggestedMax: 850, grid: { color: T.grid }, ticks: { color: T.dim, font: { family: T.font } } },
        },
      },
    });
    canvas._defiChart = chart;
    return chart;
  }

  function allocationDoughnut(canvas, weights, opts) {
    if (!ensureChart() || !canvas) return null;
    destroyExisting(canvas);
    opts = opts || {};
    const labels = Object.keys(weights);
    const data = labels.map((k) => Math.round(weights[k] * 100));
    const T = theme();
    const palette = opts.palette || T.series;
    const chart = new Chart(canvas, {
      type: "doughnut",
      data: { labels, datasets: [{ data, backgroundColor: palette.length ? labels.map((_, i) => palette[i % palette.length]) : undefined, borderColor: T.separator, borderWidth: 2 }] },
      options: {
        responsive: true, maintainAspectRatio: false, cutout: "62%",
        plugins: {
          legend: { position: "bottom", labels: { color: T.text, font: { family: T.font, size: 11 }, boxWidth: 10, padding: 10 } },
          tooltip: { callbacks: { label: (c) => `${c.label}: ${c.parsed}%` } },
        },
      },
    });
    canvas._defiChart = chart;
    return chart;
  }

  function targetVsActualBars(canvas, target, actual) {
    if (!ensureChart() || !canvas) return null;
    destroyExisting(canvas);
    const labels = Object.keys(target);
    const t = labels.map((k) => Math.round((target[k] || 0) * 100));
    // A class with no actual value (no priced positions) is a gap in the
    // series, not a bar at 0% (#137): "could not measure" is never zero.
    const a = labels.map((k) => (actual[k] == null || !isFinite(actual[k]) ? null : Math.round(actual[k] * 100)));
    const T = theme();
    const chart = new Chart(canvas, {
      type: "bar",
      data: { labels, datasets: [
        { label: "Target", data: t, backgroundColor: T.target, borderRadius: 4 },
        { label: "Actual", data: a, backgroundColor: T.actual, borderRadius: 4 },
      ] },
      options: {
        responsive: true, maintainAspectRatio: false,
        plugins: { legend: { labels: { color: T.text, font: { family: T.font } } } },
        scales: {
          x: { grid: { display: false }, ticks: { color: T.dim, font: { family: T.font } } },
          y: { suggestedMax: 100, grid: { color: T.grid }, ticks: { color: T.dim, callback: (v) => v + "%", font: { family: T.font } } },
        },
      },
    });
    canvas._defiChart = chart;
    return chart;
  }

  /* ---------- Heatmap (DOM-based, no canvas) ---------- */
  function riskColor(risk) {
    // 0 -> green, 50 -> amber, 100 -> red
    const r = Math.max(0, Math.min(100, risk));
    let h, l = 55;
    if (r < 50) { h = 140 - (r / 50) * 100; }       // 140 (green) -> 40 (amber)
    else        { h = 40  - ((r - 50) / 50) * 40; } // 40 -> 0 (red)
    return `hsl(${Math.round(h)}, 70%, ${l}%)`;
  }

  // #73: heatmap values are in the portfolio response's currency
  // (`opts.currency`, the response `fiat`), never a literal "$". A position
  // without a usable value is shown as unpriced, not as 0.
  function fmtMoney(n, currency) {
    const ccy = /^[A-Z]{3}$/.test(String(currency || "").toUpperCase()) ? String(currency).toUpperCase() : "USD";
    try {
      return new Intl.NumberFormat(undefined, { style: "currency", currency: ccy, maximumFractionDigits: 2 }).format(n);
    } catch (e) {
      return ccy + " " + (Math.round(n * 100) / 100).toLocaleString();
    }
  }

  function heatmap(container, positions, opts) {
    if (!container) return null;
    opts = opts || {};
    const currency = opts.currency || "USD";
    container.innerHTML = "";
    container.classList.add("defi-heatmap");
    positions.forEach((p) => {
      const cell = document.createElement("div");
      cell.className = "defi-heat-cell";
      cell.style.background = riskColor(p.risk);
      const v = Number(p.value_usd);
      const val = p.value_usd != null && Number.isFinite(v) ? fmtMoney(v, currency) : "unpriced";
      cell.title = `${p.name} (${p.chain}) – risk ${p.risk}/100, ${val}`;
      cell.innerHTML = `
        <div class="defi-heat-cell__name">${p.name}</div>
        <div class="defi-heat-cell__val">${p.chain} · ${val}</div>
        <div class="defi-heat-cell__val">risk ${p.risk}/100</div>
      `;
      container.appendChild(cell);
    });
    return container;
  }

  window.DefiCharts = {
    scoreTrend,
    allocationDoughnut,
    targetVsActualBars,
    heatmap,
    riskColor,
    fmtMoney,
  };
})();
