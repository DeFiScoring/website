/* DeFi Scoring – yield-risk-adjusted.js
 *
 * Module 7 — Yield & Risk-Adjusted Performance.
 * Sharpe-like risk-adjusted yield scoring, curated drawdown figures,
 * correlation to crypto-beta, and five curated illustrative drawdown values
 * for the detected RWA issuer.
 *
 * The drawdown figures are curated research values, not a modelled stress
 * test: no horizon, assumptions, confidence level or uncertainty stands
 * behind them (#231). They are always shown with the illustrative caption,
 * the record date and its source; test/claims.mjs fails an uncaptioned one.
 * Scenario runs with a horizon and assumptions are worker/lib/scenarios.js.
 *
 * Public API:
 *   window.DefiYieldRiskAdjusted.render()        -> Promise<void>
 *   window.DefiYieldRiskAdjusted.refresh()       -> Promise<void>
 *   window.DefiYieldRiskAdjusted.setIssuer(name) -> Promise<void>
 *
 * Auto-syncs with rwa-asset-score.js via the `defi:rwa:issuer` event.
 */
(function () {
  if (window.DefiYieldRiskAdjusted) return;
  // Shared research-record gate (#128): no default issuer, no generic profile, dated records only.
  const R = () => window.DefiRwaResearch;

  // -------- Curated yield dossier ---------------------------------------
  // annualYield: net APY after fees
  // sharpeRatio: trailing-12-month Sharpe vs. risk-free (3M T-bill)
  // projectedDrawdown: curated illustrative drawdown figure (%); not a modelled risk measure
  // riskCorrelation: 90-day correlation to BTC (proxy for crypto beta)
  // stressTestResults: curated illustrative drawdown % labelled [Mild, Moderate, Severe, Extreme, Recovery]
  // yieldHistory / correlationHistory: trailing 5-month series
  const YIELD_DATA = {
    "BlackRock / Securitize": {
      yieldScoreBase: 815,
      annualYield: 4.85,
      sharpeRatio: 2.9,
      projectedDrawdown: 1.0,
      riskCorrelation: 0.12,
      stressTestResults: [0.6, 1.0, 2.2, 3.5, 1.2],
      yieldHistory:       [4.55, 4.65, 4.72, 4.80, 4.85],
      correlationHistory: [0.10, 0.11, 0.13, 0.12, 0.12],
    },
    "Ondo Finance": {
      yieldScoreBase: 770,
      annualYield: 5.20,
      sharpeRatio: 2.5,
      projectedDrawdown: 2.5,
      riskCorrelation: 0.30,
      stressTestResults: [1.2, 2.0, 3.8, 5.5, 2.4],
      yieldHistory:       [4.95, 5.05, 5.10, 5.18, 5.20],
      correlationHistory: [0.22, 0.25, 0.28, 0.30, 0.30],
    },
    "Circle": {
      yieldScoreBase: 760,
      annualYield: 0.00, // USDC pays no yield to holders
      sharpeRatio: 0.0,
      projectedDrawdown: 0.5,
      riskCorrelation: 0.05,
      stressTestResults: [0.2, 0.4, 1.5, 3.0, 0.5],
      yieldHistory:       [0.0, 0.0, 0.0, 0.0, 0.0],
      correlationHistory: [0.04, 0.05, 0.05, 0.05, 0.05],
    },
    "Paxos": {
      yieldScoreBase: 750,
      annualYield: 0.00,
      sharpeRatio: 0.0,
      projectedDrawdown: 0.5,
      riskCorrelation: 0.06,
      stressTestResults: [0.2, 0.5, 1.6, 3.2, 0.6],
      yieldHistory:       [0.0, 0.0, 0.0, 0.0, 0.0],
      correlationHistory: [0.05, 0.06, 0.06, 0.06, 0.06],
    },
    "Tether": {
      yieldScoreBase: 660,
      annualYield: 0.00,
      sharpeRatio: 0.0,
      projectedDrawdown: 4.0,
      riskCorrelation: 0.20,
      stressTestResults: [1.0, 2.5, 5.0, 9.0, 3.0],
      yieldHistory:       [0.0, 0.0, 0.0, 0.0, 0.0],
      correlationHistory: [0.18, 0.20, 0.22, 0.20, 0.20],
    },
    "Franklin": {
      yieldScoreBase: 810,
      annualYield: 4.95,
      sharpeRatio: 3.0,
      projectedDrawdown: 0.9,
      riskCorrelation: 0.08,
      stressTestResults: [0.5, 0.9, 2.0, 3.2, 1.0],
      yieldHistory:       [4.70, 4.78, 4.85, 4.92, 4.95],
      correlationHistory: [0.07, 0.08, 0.09, 0.08, 0.08],
    },
    "WisdomTree": {
      yieldScoreBase: 790,
      annualYield: 4.70,
      sharpeRatio: 2.7,
      projectedDrawdown: 1.4,
      riskCorrelation: 0.14,
      stressTestResults: [0.7, 1.2, 2.5, 4.0, 1.5],
      yieldHistory:       [4.45, 4.55, 4.62, 4.68, 4.70],
      correlationHistory: [0.12, 0.13, 0.14, 0.15, 0.14],
    },
    "MakerDAO / Sky": {
      yieldScoreBase: 720,
      annualYield: 6.50, // sUSDS savings rate
      sharpeRatio: 1.8,
      projectedDrawdown: 4.5,
      riskCorrelation: 0.42,
      stressTestResults: [2.0, 3.5, 6.5, 10.5, 4.0],
      yieldHistory:       [5.50, 5.80, 6.20, 6.40, 6.50],
      correlationHistory: [0.35, 0.38, 0.40, 0.42, 0.42],
    },
    "Centrifuge": {
      yieldScoreBase: 540,
      annualYield: 8.50,
      sharpeRatio: 1.0,
      projectedDrawdown: 14.0,
      riskCorrelation: 0.72,
      stressTestResults: [5.5, 10.5, 18.0, 27.0, 8.5],
      yieldHistory:       [7.80, 8.10, 8.30, 8.45, 8.50],
      correlationHistory: [0.68, 0.70, 0.71, 0.72, 0.72],
    },
    "Maple": {
      yieldScoreBase: 600,
      annualYield: 9.20,
      sharpeRatio: 1.4,
      projectedDrawdown: 9.5,
      riskCorrelation: 0.55,
      stressTestResults: [3.5, 6.5, 12.0, 18.5, 6.0],
      yieldHistory:       [8.50, 8.80, 9.00, 9.15, 9.20],
      correlationHistory: [0.50, 0.52, 0.54, 0.55, 0.55],
    },
  };

  let activeIssuer = null;
  // What the shared gate needs to know about this page: its banner key, name, table and required fields.
  const PAGE = { id: "yield-risk-adjusted", title: "Yield & Risk-Adjusted Performance", table: YIELD_DATA,
    required: ["yieldScoreBase", "sharpeRatio", "projectedDrawdown", "riskCorrelation", "stressTestResults", "yieldHistory", "correlationHistory"] };
  let inflight = null;
  let lastResult = null;   // typed result published to DefiRwaReport

  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c])); }

  function gradeFor(score) { return globalThis.DefiRwaGrades.gradeOf(score); }
  function tierFor(score) { return globalThis.DefiRwaGrades.tierOf(score); }
  function color(score) { return globalThis.DefiRwaGrades.colorOf(score, ["#2bd4a4", "#5b8cff", "#f5b042", "#fc6464"]); }
  function correlationLabel(c) {
    if (c <= 0.20) return "Decoupled";
    if (c <= 0.40) return "Low";
    if (c <= 0.60) return "Moderate";
    return "High";
  }

  function calculate(issuerKey) {
    const data = YIELD_DATA[issuerKey];
    let score = data.yieldScoreBase;
    score += Math.floor(data.sharpeRatio * 30);
    score -= Math.floor(data.projectedDrawdown * 4);
    if (data.riskCorrelation > 0.50) score -= 50;
    if (data.riskCorrelation > 0.70) score -= 30; // additional penalty
    score = Math.min(850, Math.max(300, Math.floor(score)));
    return Object.assign({}, data, {
      score, grade: gradeFor(score), tier: tierFor(score),
      correlationTier: correlationLabel(data.riskCorrelation),
    });
  }

  // -------- rendering ----------------------------------------------------
  function renderShell(container) {
    container.innerHTML = `
      <div class="defi-card" style="text-align:center;padding:30px 20px">
        <div class="defi-empty" style="border:none;padding:0">Loading the curated yield research record…</div>
      </div>`;
  }

  // The caption every curated drawdown figure carries (#231): what it is,
  // where it came from, and when.
  function illustrativeCaption(g) {
    return `<p data-caption="illustrative-curated" style="margin:8px 0 0;font-size:11px;color:var(--defi-text-dim);line-height:1.5">` +
      `Illustrative curated values from ${esc(g.source)}, as of ${esc(g.as_of)}. They are research judgements, not the output ` +
      `of a scenario run or a risk model: no horizon, assumptions or uncertainty range stands behind them.</p>`;
  }

  function buildHtml(issuerDisplay, r, matched, g) {
    const c = color(r.score);
    const yieldDisplay = r.annualYield > 0 ? r.annualYield.toFixed(2) + "%" : "n/a (non-yield-bearing)";

    const factsRow = (label, value, valueColor) => `
      <div style="display:flex;justify-content:space-between;gap:12px;padding:10px 0;border-bottom:1px solid rgba(148,163,184,.1)">
        <span style="font-size:13px;color:var(--defi-text-dim)">${esc(label)}</span>
        <strong style="font-size:13px;${valueColor ? "color:" + valueColor : ""}">${esc(value)}</strong>
      </div>`;

    const matchBadge = matched
      ? `<span class="defi-chip" style="background:rgba(43,212,164,.12);color:#2bd4a4;border-color:rgba(43,212,164,.3)">Yield profile matched</span>`
      : `<span class="defi-chip" style="background:rgba(252,100,100,.12);color:#fc6464;border-color:rgba(252,100,100,.3)">Issuer not in registry</span>`;

    return `
      <div class="defi-grid" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:18px;margin-bottom:18px">

        <div class="defi-card" style="text-align:center">
          <div class="defi-card__title" style="display:flex;justify-content:space-between;align-items:center">
            <span>Yield &amp; Risk-Adjusted</span>
            <button id="yield-refresh-btn" class="defi-btn defi-btn--ghost" type="button" style="font-size:12px;padding:4px 10px">Refresh</button>
          </div>
          <div style="font-size:64px;font-weight:800;line-height:1;color:${c};margin-top:18px">${r.score}</div>
          <div style="font-size:28px;font-weight:700;margin-top:4px">${r.grade}</div>
          <div style="display:inline-block;margin-top:14px;padding:6px 14px;border-radius:999px;font-size:13px;font-weight:600;background:${c}22;color:${c}">${r.tier}</div>
          <div style="margin-top:14px;display:flex;gap:6px;justify-content:center;flex-wrap:wrap">${matchBadge}</div>
          <div style="margin-top:12px;font-size:12px;color:var(--defi-text-dim)">Annual yield: <strong style="color:var(--defi-text)">${esc(yieldDisplay)}</strong></div>
        </div>

        <div class="defi-card">
          <div class="defi-card__title">📊 Risk-adjusted metrics</div>
          <div style="margin-top:8px">
            ${factsRow("Sharpe ratio (12M)", r.sharpeRatio.toFixed(2))}
            ${factsRow("Curated drawdown figure (illustrative)", r.projectedDrawdown.toFixed(1) + "%", "#fc6464")}
            ${factsRow("BTC correlation (90d)", r.riskCorrelation.toFixed(2) + " · " + r.correlationTier)}
            ${factsRow("Net APY", yieldDisplay, r.annualYield > 0 ? "#2bd4a4" : "")}
          </div>
          ${illustrativeCaption(g)}
        </div>

        <div class="defi-card">
          <div class="defi-card__title">Illustrative curated drawdowns</div>
          <div style="height:240px;margin-top:10px"><canvas id="yield-stress-chart" role="img" aria-label="${esc(stressAria(r.stressTestResults))}"></canvas></div>
          ${illustrativeCaption(g)}
        </div>

      </div>

      <div class="defi-grid" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,320px),1fr));gap:18px;margin-bottom:18px">
        <div class="defi-card" style="min-width:0">
          <div class="defi-card__title">Yield history (5 months)</div>
          <div style="height:240px;margin-top:10px"><canvas id="yield-history-chart"></canvas></div>
        </div>
        <div class="defi-card" style="min-width:0">
          <div class="defi-card__title">BTC correlation history (5 months)</div>
          <div style="height:240px;margin-top:10px"><canvas id="yield-correlation-chart"></canvas></div>
        </div>
      </div>

      <div class="defi-card">
        <div style="font-size:11px;color:var(--defi-text-dim);line-height:1.5">
          Risk-adjusted scoring rewards Sharpe ratio (+30 / unit) and penalizes the curated drawdown figure (−4 / pp) and
          BTC correlation above 0.5 (−50, with an additional −30 above 0.7). The five drawdown bars (Mild, Moderate,
          Severe, Extreme and Recovery) are illustrative curated values from the research record, not a modelled
          stress test. Non-yield-bearing stablecoins
          (USDC, USDT, USDP) are scored on capital preservation rather than APY. Not investment advice.
          Full methodology in /methodology/.
        </div>
      </div>`;
  }

  const STRESS_LABELS = ["Mild", "Moderate", "Severe", "Extreme", "Recovery"];
  function stressAria(values) {
    return "Illustrative curated drawdowns: " + STRESS_LABELS.map((l, i) => l + " " + values[i] + "%").join(", ");
  }

  function renderStressChart(values, g) {
    if (!window.DefiCharts) return;  // the figures above still stand without the chart helper
    window.DefiCharts.series(document.getElementById("yield-stress-chart"), {
      entry: "ranking", form: "bar", title: "Illustrative curated drawdowns", unit: "drawdown, %",
      period: "one review", pointLabel: "Case",
      source: g.source, asOf: g.as_of, staleFrom: g.status === "stale" ? 0 : null,
      labels: STRESS_LABELS, series: [{ label: "Curated drawdown (illustrative)", data: values }], note: "Research judgements, not modelled results.",
    });
  }

  function renderYieldRiskChart(yields, correlations, g) {
    if (!window.DefiCharts) return;  // the figures above still stand without the chart helper
    window.DefiCharts.series(document.getElementById("yield-history-chart"), {
      entry: "trend", form: "line", title: "Yield history", unit: "net APY, %",
      period: "5 monthly values", pointLabel: "Position",
      source: g.source, asOf: g.as_of, staleFrom: g.status === "stale" ? 0 : null,
      labels: window.DefiCharts.periods(yields.length, "mo"), series: [{ label: "Yield", data: yields }], min: 0, note: "The record gives the order of the values, not a date for each.",
    });
    window.DefiCharts.series(document.getElementById("yield-correlation-chart"), {
      entry: "trend", form: "line", title: "BTC correlation history", unit: "correlation coefficient",
      period: "5 monthly values", pointLabel: "Position",
      source: g.source, asOf: g.as_of, staleFrom: g.status === "stale" ? 0 : null,
      labels: window.DefiCharts.periods(correlations.length, "mo"), series: [{ label: "BTC correlation", data: correlations }], min: -1, max: 1, note: "The record gives the order of the values, not a date for each.",
    });
  }

  // -------- public render ------------------------------------------------
  async function render(force) {
    const container = document.getElementById("yield-risk-adjusted-container");
    if (!container) return;
    if (inflight && !force) return inflight;

    renderShell(container);

    inflight = (async () => {
      try {
        const g = R().gate({ table: PAGE.table, chosen: activeIssuer, required: PAGE.required });
        R().publishUsable(PAGE);
        if (!g.ok) {
          container.innerHTML = R().stateHtml(PAGE, g);
          R().bindChooser(container, setIssuer);
          lastResult = R().publish("yieldRiskAdjusted", R().result(g, null));
          return;
        }
        const result = calculate(g.key);
        container.innerHTML = R().recordBanner(g, PAGE) + buildHtml(g.key, result, true, g);
        R().bindChooser(container, setIssuer);
        lastResult = R().publish("yieldRiskAdjusted", R().result(g, result.score));
        const btn = document.getElementById("yield-refresh-btn");
        if (btn) btn.addEventListener("click", () => render(true));
        renderStressChart(result.stressTestResults, g);
        renderYieldRiskChart(result.yieldHistory, result.correlationHistory, g);
      } catch (err) {
        console.warn("[yield-risk-adjusted] render failed:", err);
        container.innerHTML = `
          <div class="defi-card" style="text-align:center;padding:30px 20px">
            <div style="color:#fca5a5;font-size:14px">Could not load yield data right now.</div>
            <div style="font-size:12px;color:var(--defi-text-dim);margin-top:8px">${esc(err && err.message || String(err))}</div>
          </div>`;
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  }

  function setIssuer(name) { activeIssuer = name || null; return render(true); }

  function init() {
    if (!document.getElementById("yield-risk-adjusted-container")) return;
    render(false);
    window.addEventListener("defi:rwa:issuer", (e) => {
      // A null issuer propagates: an unassigned asset score clears this module too (#121/#128).
      const newIssuer = R().issuerFromEvent(e);
      if (newIssuer !== activeIssuer) {
        activeIssuer = newIssuer;
        render(true);
      }
    });
    if (window.DefiWallet && typeof window.DefiWallet.on === "function") {
      window.DefiWallet.on("change", () => render(true));
    }
  }

  window.DefiYieldRiskAdjusted = { render: () => render(false), refresh: () => render(true), setIssuer,
    result: () => lastResult, records: YIELD_DATA };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
