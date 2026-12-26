/* DeFi Scoring – charts-forms.js
 *
 * Ready-made chart forms and the DOM risk heatmap, added to window.DefiCharts.
 * Load after charts.js, which holds the constructor and the colours.
 *
 *   DefiCharts.series(canvas, opts)   labelled bar or line chart, chart and table from one dataset
 *   DefiCharts.periods(n, unit)       position labels for a series whose points carry no date
 *   DefiCharts.scoreTrend(canvas, history)
 *   DefiCharts.allocationDoughnut(canvas, weights, opts)
 *   DefiCharts.targetVsActualBars(canvas, target, actual)
 *   DefiCharts.heatmap(container, positions, { currency })  (#73: the response `fiat`)
 */
(function () {
  const { construct, draw, theme } = window.DefiCharts;

  function ensureChart() {
    if (typeof window.Chart === "undefined") {
      console.error("Chart.js is not loaded. Include the CDN script before charts-forms.js.");
      return false;
    }
    return true;
  }

  // Curated series store values in order and no date per value. Counting back
  // from today would invent observation dates, so points are named by position.
  function periods(n, unit) {
    const out = [];
    for (let i = n - 1; i >= 0; i--) out.push(i === 0 ? "latest" : i + (unit ? " " + unit : "") + " earlier");
    return out;
  }

  const plotted = (v) => (typeof v === "number" && isFinite(v) ? v : null);

  /**
   * One labelled bar or line chart whose table is built from the same arrays.
   * opts: { entry, form: "bar"|"line", title, unit, period, source, asOf, universe,
   *         pointLabel, labels, series: [{ label, data }], min, max, suggestedMin,
   *         suggestedMax, format, staleFrom, note, empty }
   * A missing value is null: a gap in the chart and a status in the table.
   * Points from index `staleFrom` on are drawn dashed, in a separate dataset,
   * never joined to the observed ones, and marked "Stale" in the table.
   */
  function series(canvas, opts) {
    const T = theme();
    const labels = opts.labels;
    const list = opts.series.map((s) => ({ label: s.label, data: labels.map((_, i) => plotted(s.data[i])) }));
    const from = Number.isInteger(opts.staleFrom) && opts.staleFrom < labels.length ? opts.staleFrom : null;
    const fmt = opts.format || ((v) => v.toLocaleString("en-US", { maximumFractionDigits: 2 }));
    const line = opts.form === "line";
    const colour = (i) => (list.length === 1 && line ? T.line : T.series[i % (T.series.length || 1)]);
    const dataset = (s, i, stale) => ({
      label: s.label + (stale ? " (stale)" : ""),
      data: s.data.map((v, k) => (from == null || (k >= from) === stale ? v : null)),
      borderColor: colour(i), backgroundColor: line ? "transparent" : colour(i),
      borderWidth: 2, borderDash: stale ? [5, 4] : [],
      ...(line ? { tension: 0, pointRadius: 3, spanGaps: false, fill: false, pointStyle: stale ? "crossRot" : "circle" } : { borderRadius: 6, grouped: from == null }),
    });
    const datasets = [];
    list.forEach((s, i) => {
      if (from !== 0) datasets.push(dataset(s, i, false));
      if (from != null) datasets.push(dataset(s, i, true));
    });

    const sentences = list.map((s) => {
      const at = s.data.map((v, i) => [v, labels[i]]).filter((x) => x[0] != null);
      const name = list.length > 1 ? s.label + ": " : "";
      if (!at.length) return name + "no values.";
      const lo = at.reduce((a, b) => (b[0] < a[0] ? b : a)), hi = at.reduce((a, b) => (b[0] > a[0] ? b : a));
      const missing = s.data.length - at.length;
      return name + at.length + " value" + (at.length === 1 ? "" : "s") + "; lowest " + fmt(lo[0]) + " (" + lo[1] + "), highest " + fmt(hi[0]) + " (" + hi[1] + ")." +
        (missing ? " " + missing + (missing === 1 ? " point has" : " points have") + " no value, shown as a gap." : "");
    });
    if (from != null) sentences.push((labels.length - from) + " of " + labels.length + " points are stale.");
    if (opts.note) sentences.push(opts.note);

    const columns = [{ key: "point", label: opts.pointLabel || "Point", rowHeader: true }]
      .concat(list.map((s, i) => ({ key: "s" + i, label: s.label, numeric: true, format: opts.format })));
    if (from != null) columns.push({ key: "status", label: "Status" });
    const axis = { ticks: { color: T.dim, font: { family: T.font } } };
    return draw(canvas, {
      entry: opts.entry,
      canDraw: list.some((s) => s.data.some((v) => v != null)),
      spec: {
        title: opts.title, unit: opts.unit, period: opts.period, source: opts.source,
        asOf: opts.asOf, universe: opts.universe, summary: sentences.join(" "),
        empty: opts.empty, columns,
        rows: labels.map((point, i) => {
          const row = { point };
          list.forEach((s, k) => { row["s" + k] = s.data[i]; });
          if (from != null) row.status = i >= from ? "Stale" : "Observed";
          return row;
        }),
      },
      config: {
        type: line ? "line" : "bar",
        data: { labels, datasets },
        options: {
          responsive: true, maintainAspectRatio: false, animation: false,
          plugins: { legend: { display: datasets.length > 1, labels: { color: T.text, font: { family: T.font }, boxWidth: 12 } } },
          scales: {
            // Every bar keeps its name; on a narrow screen Chart.js would drop some.
            x: { ...axis, ticks: { ...axis.ticks, autoSkip: line }, grid: { display: false } },
            y: { ...axis, title: { display: true, text: opts.unit, color: T.dim }, grid: { color: T.grid },
              ticks: { ...axis.ticks, ...(opts.format ? { callback: opts.format } : {}) },
              beginAtZero: opts.form === "bar", min: opts.min, max: opts.max, suggestedMin: opts.suggestedMin, suggestedMax: opts.suggestedMax },
          },
        },
      },
    });
  }

  function scoreTrend(canvas, history) {
    if (!ensureChart() || !canvas) return null;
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
    const chart = construct(canvas, "trend", {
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
    return chart;
  }

  function allocationDoughnut(canvas, weights, opts) {
    if (!ensureChart() || !canvas) return null;
    opts = opts || {};
    const labels = Object.keys(weights);
    const data = labels.map((k) => Math.round(weights[k] * 100));
    const T = theme();
    const palette = opts.palette || T.series;
    const chart = construct(canvas, "composition", {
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
    return chart;
  }

  function targetVsActualBars(canvas, target, actual) {
    if (!ensureChart() || !canvas) return null;
    const labels = Object.keys(target);
    const t = labels.map((k) => Math.round((target[k] || 0) * 100));
    // A class with no actual value (no priced positions) is a gap in the
    // series, not a bar at 0% (#137): "could not measure" is never zero.
    const a = labels.map((k) => (actual[k] == null || !isFinite(actual[k]) ? null : Math.round(actual[k] * 100)));
    const T = theme();
    const chart = construct(canvas, "limit", {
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

  // A tile is coloured by its risk number. Without one it is neutral and says
  // so: a colour, or "risk undefined", would claim a rating nobody gave. Names
  // come from the token contract, so they are only ever written as text.
  function heatmap(container, positions, opts) {
    if (!container) return null;
    opts = opts || {};
    const currency = opts.currency || "USD";
    container.innerHTML = "";
    container.classList.add("defi-heatmap");
    positions.forEach((p) => {
      const cell = document.createElement("div");
      const rated = Number.isFinite(p.risk);
      cell.className = "defi-heat-cell" + (rated ? "" : " defi-heat-cell--unrated");
      if (rated) cell.style.background = riskColor(p.risk);
      const risk = rated ? "risk " + p.risk + "/100" : "not scored";
      const v = Number(p.value_usd);
      const val = p.value_usd != null && Number.isFinite(v) ? fmtMoney(v, currency) : "unpriced";
      cell.title = `${p.name} (${p.chain}) – ${risk}, ${val}`;
      [["name", p.name], ["val", `${p.chain} · ${val}`], ["val", risk]].forEach(([part, text]) => {
        const line = document.createElement("div");
        line.className = `defi-heat-cell__${part}`;
        line.textContent = text;
        cell.appendChild(line);
      });
      container.appendChild(cell);
    });
    return container;
  }

  Object.assign(window.DefiCharts, {
    series, periods, scoreTrend, allocationDoughnut, targetVsActualBars, heatmap, riskColor, fmtMoney,
  });
})();
