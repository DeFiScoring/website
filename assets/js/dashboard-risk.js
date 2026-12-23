/* DeFi Scoring – dashboard-risk.js
 *
 * Page controller for /dashboard/risk-profiler/.
 * Wires the profile picker, calls DefiAPI.getPortfolio + DefiProfiler.profile,
 * and renders the cards / charts / heatmap.
 */
(function () {
  let selectedId = "balanced";
  let lastPortfolio = null;
  let lastResult = null;
  let running = false;

  function $ (id) { return document.getElementById(id); }
  function profilesById() {
    const map = {};
    (window.DEFI_RISK_PROFILES || []).forEach((p) => { map[p.id] = p; });
    return map;
  }

  function bandFor(score) {
    if (score >= 85) return { label: "On target", cls: "defi-alignment--on-target" };
    if (score >= 65) return { label: "Slight drift", cls: "defi-alignment--slight-drift" };
    if (score >= 40) return { label: "Drifting", cls: "defi-alignment--drifting" };
    return { label: "Off target", cls: "defi-alignment--off-target" };
  }

  function setStatus(msg, kind) {
    const el = $("risk-source");
    if (!el) return;
    el.textContent = msg || "";
    el.style.color = kind === "error" ? "#fca5a5"
      : kind === "ok" ? "var(--defi-text-dim)"
      : "var(--defi-text-dim)";
  }

  function setRunning(on) {
    running = on;
    const btn = $("risk-run-btn");
    if (!btn) return;
    btn.disabled = on;
    btn.textContent = on ? "Running…" : "Run risk profile";
    btn.style.opacity = on ? "0.7" : "";
    btn.style.cursor = on ? "wait" : "";
  }

  function renderPicker() {
    const wrap = $("risk-profile-picker");
    if (!wrap) return;
    wrap.innerHTML = "";
    (window.DEFI_RISK_PROFILES || []).forEach((p) => {
      const card = document.createElement("button");
      card.type = "button";
      card.className = "defi-btn defi-btn--ghost";
      card.style.cssText = "text-align:left;padding:14px;display:flex;flex-direction:column;gap:6px;align-items:flex-start;height:auto;border-color:" + (selectedId === p.id ? p.color : "var(--defi-border)");
      card.innerHTML = `
        <span style="display:flex;align-items:center;gap:8px;font-weight:700">
          <span style="display:inline-block;width:10px;height:10px;border-radius:50%;background:${p.color}"></span>
          ${p.name}
        </span>
        <span style="font-size:12px;color:var(--defi-text-dim);line-height:1.4">${p.summary}</span>
        <span style="font-size:11px;color:var(--defi-text-dim)">Max LTV ${Math.round(p.target.max_ltv*100)}% · Min HF ${p.target.min_health_factor}</span>
      `;
      card.addEventListener("click", () => { selectedId = p.id; renderPicker(); });
      wrap.appendChild(card);
    });
  }

  async function loadPortfolio(force) {
    const wallet = window.DefiState && window.DefiState.wallet;
    if (!wallet) throw new Error("No wallet connected");
    if (!window.DefiAPI || !window.DefiAPI.getPortfolio) {
      throw new Error("Wallet/portfolio client not loaded (dashboard.js missing)");
    }
    if (force || !lastPortfolio || lastPortfolio.wallet !== wallet) {
      lastPortfolio = await window.DefiAPI.getPortfolio(wallet);
    }
    if (!lastPortfolio || typeof lastPortfolio !== "object") {
      throw new Error("Portfolio fetch returned no data");
    }
    return lastPortfolio;
  }

  async function run(opts) {
    if (running) return;
    const wallet = window.DefiState && window.DefiState.wallet;
    if (!wallet) {
      setStatus("Connect a wallet first.", "error");
      return;
    }
    const target = profilesById()[selectedId];
    if (!target) {
      setStatus("Selected profile not found.", "error");
      return;
    }

    setRunning(true);
    setStatus("Loading on-chain portfolio…");

    try {
      await loadPortfolio(opts && opts.force);

      setStatus("Computing alignment…");
      const result = await window.DefiProfiler.profile({
        wallet,
        portfolio: lastPortfolio,
        target_profile_id: selectedId,
        target,
      });
      if (window.DefiAuth && window.DefiAuth.isSessionExpired && window.DefiAuth.isSessionExpired()) {
        renderUnavailable("Session ended. Sign in again to see your allocation.", "signed-out"); return;
      }
      if (window.DefiState.wallet !== wallet) {
        renderUnavailable("Wallet changed; run the profile again.", "unavailable"); return;
      }
      if (result.unavailable || result.score == null) {
        renderUnavailable(result.summary, result.reason === "session_ended" ? "signed-out" : "unavailable");
        return;
      }
      lastResult = result;
      render(result, target);
      // Anonymized telemetry — risk profile name comes from the selected target.
      if (window.DefiIntel) {
        window.DefiIntel.log("profiler_run", {
          riskProfile: (target && target.label) || (target && target.name) || null,
          metadata: { alignment: result.score, source: result.source },
        });
      }

      const srcMsg = result.source === "ai"
        ? "Source: AI Worker"
        : "Source: local computation (AI Worker unreachable)";
      setStatus(srcMsg, "ok");
    } catch (e) {
      console.error("[risk-profiler] run failed:", e);
      const ended = e && e.status === 401 || (window.DefiAuth && window.DefiAuth.isSessionExpired && window.DefiAuth.isSessionExpired());
      renderUnavailable(ended ? "Session ended. Sign in again to see your allocation."
        : "Portfolio or profile unavailable. Retry the profile.", ended ? "signed-out" : "unavailable");
    } finally {
      setRunning(false);
    }
  }

  function renderUnavailable(message, state) {
    lastResult = null;
    lastPortfolio = null;
    const label = state === "signed-out" ? "Session ended" : "Unavailable";
    ["risk-score", "risk-band", "risk-breaches", "risk-top-proto", "risk-top-pct", "risk-longtail"].forEach((id) => {
      const node = $(id);
      if (!node) return;
      node.setAttribute("data-state", state);
      node.textContent = label;
    });
    const band = $("risk-band");
    if (band) band.className = "defi-card__delta";
    const summary = $("risk-summary");
    if (summary) summary.textContent = message;
    const recs = $("risk-recs");
    if (recs) recs.textContent = "";
    const heatmap = $("risk-heatmap");
    if (heatmap) heatmap.textContent = "";
    ["risk-target-chart", "risk-bars-chart"].forEach(id => {
      const canvas = $(id);
      if (!canvas) return;
      if (window.Chart && typeof window.Chart.getChart === "function") {
        const chart = window.Chart.getChart(canvas); if (chart) chart.destroy();
      }
      canvas.style.display = "none";
      if (window.DefiChartTable) window.DefiChartTable.attach(canvas, {
        title: "Allocation", summary: message, empty: message, expanded: false,
        columns: [{ key: "cls", label: "Asset class" }, { key: "actual", label: "Actual" }], rows: [],
      });
    });
    fxNotice(null);
    setStatus(message, "error");
  }

  function render(result, target) {
    ["risk-score", "risk-band", "risk-breaches", "risk-top-proto", "risk-top-pct", "risk-longtail"].forEach((id) => {
      const el = $(id); if (el) el.removeAttribute("data-state");
    });
    const band = bandFor(result.score);
    $("risk-score").textContent = result.score + "/100";
    const bandEl = $("risk-band");
    bandEl.textContent = band.label;
    bandEl.className = "defi-card__delta " + band.cls;
    $("risk-breaches").textContent = result.limit_breaches.length;

    const concEntries = Object.entries(result.concentration || {}).sort((a, b) => b[1] - a[1]);
    const topProto = concEntries[0] || ["—", 0];
    $("risk-top-proto").textContent = topProto[0];
    $("risk-top-pct").textContent = (topProto[1] || 0).toFixed(1) + "% of portfolio";

    const positions = (lastPortfolio && lastPortfolio.positions) || [];
    const total = positions.reduce((s, p) => s + (p.value_usd || 0), 0) || 1;
    const ltUsd = positions.reduce((s, p) => {
      const cls = (window.DEFI_PROTOCOL_CLASSES || {})[p.name] || "long_tail";
      return s + (cls === "long_tail" ? (p.value_usd || 0) : 0);
    }, 0);
    $("risk-longtail").textContent = ((ltUsd / total) * 100).toFixed(1) + "%";

    $("risk-summary").textContent = result.summary || "";
    const recs = $("risk-recs");
    recs.innerHTML = "";
    (result.recommendations || []).forEach((r) => {
      const li = document.createElement("li");
      li.textContent = r;
      recs.appendChild(li);
    });

    const actual = {};
    Object.keys(target.weights || {}).forEach((k) => { actual[k] = 0; });
    positions.forEach((p) => {
      const cls = (window.DEFI_PROTOCOL_CLASSES || {})[p.name] || "long_tail";
      actual[cls] = (actual[cls] || 0) + (p.value_usd || 0) / total;
    });
    allocationTables(target, actual, !!positions.length);

    if (window.DefiCharts) {
      // Each chart on its own: one that fails to draw hides its canvas and
      // opens its table, and does not stop the others.
      // The heatmap is drawn in the DOM, not by Chart.js, and has no table.
      const draw = (id, fn, hasTable) => {
        try { fn($(id)); } catch (e) {
          console.warn("[risk-profiler] " + id + " failed:", e);
          if (hasTable && window.DefiChartTable && window.DefiChartTable.fallback) window.DefiChartTable.fallback($(id));
        }
      };
      draw("risk-target-chart", (c) => window.DefiCharts.allocationDoughnut(c, target.weights), true);
      draw("risk-bars-chart", (c) => window.DefiCharts.targetVsActualBars(c, target.weights, positions.length ? actual : {}), true);
      // #73: format in the currency the figures are in. A response without
      // `fiat` is dollar-denominated, so it falls back to USD, never to the
      // preferred currency.
      draw("risk-heatmap", (c) => window.DefiCharts.heatmap(c, positions, { currency: portfolioCurrency(lastPortfolio) }));
    }
    fxNotice(lastPortfolio);
  }

  function portfolioCurrency(p) {
    const f = String((p && p.fiat) || "USD").toUpperCase();
    return /^[A-Z]{3}$/.test(f) ? f : "USD";
  }

  // Same wording as the portfolio page: when the requested currency's rate is
  // unavailable the worker prices in USD and says so.
  function fxNotice(p) {
    const el = $("risk-fx-note");
    if (!el) return;
    const fiat = portfolioCurrency(p);
    const req = p && p.requested_fiat ? String(p.requested_fiat).toUpperCase() : "";
    const text = req && req !== fiat ? "Shown in " + fiat + ": the USD→" + req + " rate is unavailable right now." : "";
    el.textContent = text;
    el.hidden = !text;
  }

  // Text and table equivalents of the two allocation charts (#137). Values
  // use the same rounding the charts plot (charts.js: Math.round(w * 100)).
  // Written before Chart.js is touched; when it did not load, the canvases are
  // hidden and the tables open, so the comparison is still readable.
  function allocationTables(target, actual, hasPositions) {
    const T = window.DefiChartTable;
    if (!T) return;
    const hasChart = typeof window.Chart !== "undefined";
    const pct = (w) => (typeof w === "number" && isFinite(w) ? Math.round(w * 100) : null);
    const name = (k) => String(k).replace(/_/g, " ");
    const weights = target.weights || {};
    const keys = Object.keys(weights);
    const asOf = new Date();
    const profile = target.name || target.label || target.id || "selected";

    const tRows = keys.map((k) => ({ cls: name(k), target: pct(weights[k]) }));
    const top = tRows.slice().sort((a, b) => (b.target || 0) - (a.target || 0))[0];
    const tCanvas = $("risk-target-chart");
    if (tCanvas) {
      tCanvas.style.display = hasChart ? "" : "none";
      T.attach(tCanvas, {
        entry: "composition", period: "current profile", source: "selected risk profile",
        title: "Target allocation", unit: "% of portfolio, " + profile + " profile", asOf: asOf, expanded: !hasChart,
        summary: keys.length
          ? "The " + profile + " profile targets " + keys.length + " asset classes; the largest is " + top.cls + " at " + top.target + "%."
          : "The selected profile has no target weights.",
        columns: [{ key: "cls", label: "Asset class", rowHeader: true }, { key: "target", label: "Target", unit: "%", numeric: true }],
        rows: tRows, empty: "No target weights.",
      });
    }

    const bRows = keys.map((k) => {
      const t = pct(weights[k]);
      const a = hasPositions ? pct(actual[k] || 0) : null;
      return { cls: name(k), target: t, actual: a, gap: a == null || t == null ? null : a - t };
    });
    const worst = bRows.filter((r) => r.gap != null).sort((x, y) => Math.abs(y.gap) - Math.abs(x.gap))[0];
    const bCanvas = $("risk-bars-chart");
    if (bCanvas) {
      bCanvas.style.display = hasChart ? "" : "none";
      T.attach(bCanvas, {
        entry: "limit", period: "current positions", source: "selected risk profile and wallet scan",
        title: "Target vs actual by class", unit: "% of portfolio value", asOf: asOf, expanded: !hasChart,
        summary: !hasPositions
          ? "No priced positions were found, so actual allocation is not available."
          : worst
            ? "Largest gap: " + worst.cls + " is " + worst.actual + "% against a " + worst.target + "% target (" + (worst.gap > 0 ? "+" : "") + worst.gap + " points)."
            : "Actual allocation matches the target in every class.",
        columns: [
          { key: "cls", label: "Asset class", rowHeader: true },
          { key: "target", label: "Target", unit: "%", numeric: true },
          { key: "actual", label: "Actual", unit: "%", numeric: true },
          { key: "gap", label: "Gap (points)", numeric: true, format: (v) => (v > 0 ? "+" : "") + v },
        ],
        rows: bRows, empty: "No target weights.",
      });
    }
  }

  function show(connected) {
    const empty = $("defi-risk-empty");
    const grid = $("defi-risk-grid");
    if (empty) empty.style.display = connected ? "none" : "";
    if (grid) grid.style.display = connected ? "" : "none";
  }

  function init() {
    renderPicker();
    const btn = $("risk-run-btn");
    if (btn) {
      // Defensive: clear any pre-existing handlers and bind once.
      btn.replaceWith(btn.cloneNode(true));
      const fresh = $("risk-run-btn");
      fresh.addEventListener("click", (ev) => { ev.preventDefault(); run({ force: true }); });
    }
    const connected = !!(window.DefiState && window.DefiState.wallet);
    show(connected);
    if (connected) run();   // auto-run once on first visit
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
  document.addEventListener("defi:wallet-changed", () => {
    lastPortfolio = null;
    const connected = !!(window.DefiState && window.DefiState.wallet);
    show(connected);
    if (connected) {
      renderUnavailable("Wallet changed; loading allocation.", "unavailable");
      run({ force: true });
    }
  });
  document.addEventListener("defi:scan", () => { lastPortfolio = null; run({ force: true }); });
  window.addEventListener("defi:session-expired", () => {
    renderUnavailable("Session ended. Sign in again to see your allocation.", "signed-out");
  });
})();
