/* DeFi Scoring – health-score.js
 *
 * Drives the #defi-health widget defined by _includes/health-score.html.
 * Reads the 300–850 score from GET /api/wallet-score (#180), then renders the
 * gauge, pillar breakdown, adjustments list, and a Chart.js trend line from
 * GET /api/health-score/{wallet}/history. No page includes the widget today.
 */
(function () {
  if (window.__defiHealthInit) return;
  window.__defiHealthInit = true;

  const STYLE_ID = "defi-health-style";
  const CSS = `
    .defi-health{border:1px solid var(--defi-border,rgba(148,163,184,.25));border-radius:14px;padding:22px;background:var(--defi-card-bg,rgba(15,23,42,.4));color:var(--defi-text,#e6ebff);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;max-width:920px;margin:24px auto}
    .defi-health__head{display:flex;justify-content:space-between;gap:18px;flex-wrap:wrap;align-items:flex-start;margin-bottom:18px}
    .defi-health__title{margin:0 0 6px;font-size:18px;font-weight:700}
    .defi-health__subtitle{margin:0;color:var(--defi-text-dim,#94a3b8);font-size:13px;line-height:1.5;max-width:560px}
    .defi-health__actions{display:flex;gap:8px;flex-wrap:wrap}
    .defi-health .defi-btn{padding:8px 14px;border-radius:8px;font:600 13px/1 inherit;border:1px solid transparent;cursor:pointer;transition:opacity .15s;text-decoration:none;display:inline-flex;align-items:center}
    .defi-health .defi-btn:disabled{opacity:.5;cursor:not-allowed}
    .defi-health .defi-btn--primary{background:#5b8cff;color:#fff;border-color:#5b8cff}
    .defi-health .defi-btn--primary:hover:not(:disabled){background:#4574e6}
    .defi-health .defi-btn--ghost{background:transparent;color:var(--defi-text,#e6ebff);border-color:var(--defi-border,rgba(148,163,184,.4))}
    .defi-health .defi-btn--ghost:hover{background:rgba(148,163,184,.08)}
    .defi-health__wallet{font:500 13px/1.4 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:var(--defi-text-dim,#94a3b8);background:rgba(148,163,184,.08);padding:8px 12px;border-radius:8px;margin-bottom:14px;word-break:break-all}
    .defi-health__notice{font-size:13px;line-height:1.5;padding:10px 14px;border-radius:8px;margin-bottom:14px;background:rgba(91,140,255,.08);color:#93c5fd;border:1px solid rgba(91,140,255,.3)}
    .defi-health__notice--err{background:rgba(239,68,68,.08);color:#fca5a5;border-color:rgba(239,68,68,.3)}
    .defi-health__gauge-wrap{position:relative;max-width:280px;margin:0 auto 22px}
    .defi-health__gauge{width:100%;display:block}
    .defi-health__gauge-track{stroke:rgba(148,163,184,.18)}
    .defi-health__gauge-fill{stroke-linecap:round;transition:stroke-dasharray .8s ease,stroke .4s ease}
    .defi-health__gauge-center{position:absolute;left:0;right:0;bottom:6px;text-align:center}
    .defi-health__score{font-size:42px;font-weight:800;line-height:1;font-variant-numeric:tabular-nums}
    .defi-health__band{font-size:12px;text-transform:uppercase;letter-spacing:.12em;font-weight:700;margin-top:4px;color:var(--defi-text-dim,#94a3b8)}
    /* Band colours are appended below from score-bands.js, not typed here.
       They used to read #4ade80/#86efac/#facc15/#fca5a5 — two greens for
       Excellent and Good, which is the exact ambiguity the glyphs exist to
       remove, and a palette no other surface in the product used. */
    .defi-health__breakdown{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px;margin-bottom:16px}
    .defi-health__pillar{padding:12px 14px;border-radius:10px;background:rgba(148,163,184,.06);border:1px solid var(--defi-border,rgba(148,163,184,.18))}
    .defi-health__pillar-row{display:flex;justify-content:space-between;align-items:baseline;margin-bottom:4px}
    .defi-health__pillar-name{font-size:12px;text-transform:uppercase;letter-spacing:.06em;color:var(--defi-text-dim,#94a3b8);font-weight:700}
    .defi-health__pillar-weight{font-size:12px;color:var(--defi-text-dim,#94a3b8);font-weight:600}
    .defi-health__pillar-bar{height:6px;border-radius:3px;background:rgba(148,163,184,.15);overflow:hidden;margin:6px 0 8px}
    .defi-health__pillar-bar-fill{height:100%;border-radius:3px;transition:width .6s ease,background .3s ease}
    .defi-health__pillar-finding{font-size:12px;line-height:1.45;color:var(--defi-text-dim,#cbd5e1)}
    .defi-health__pillar-unreal{font-size:12px;color:#facc15;font-weight:700;text-transform:uppercase;letter-spacing:.06em;margin-top:4px;display:block}
    .defi-health__adjustments{padding:10px 14px;border-radius:8px;background:rgba(91,140,255,.06);border:1px solid rgba(91,140,255,.25);margin-bottom:16px;font-size:12px;line-height:1.6;color:var(--defi-text,#e6ebff)}
    .defi-health__adjustments strong{display:block;margin-bottom:4px;font-size:12px;text-transform:uppercase;letter-spacing:.06em;color:var(--defi-text-dim,#93c5fd)}
    .defi-health__trend{margin-bottom:14px}
    .defi-health__trend-title{font-size:12px;text-transform:uppercase;letter-spacing:.06em;color:var(--defi-text-dim,#94a3b8);font-weight:700;margin-bottom:8px}
    .defi-health__trend-empty{font-size:12px;color:var(--defi-text-dim,#94a3b8);font-style:italic;margin-top:8px}
    .defi-health__methodology{font-size:12px;color:var(--defi-text-dim,#94a3b8);margin:0;line-height:1.5;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
  `;

  const PILLAR_META = {
    loan_reliability:    { label: "Loan reliability",    color: "#5b8cff" },
    liquidity_provision: { label: "Liquidity provision", color: "#a78bfa" },
    governance:          { label: "Governance",          color: "#22d3ee" },
    account_age:         { label: "Account age",         color: "#facc15" },
  };

  function $(id) { return document.getElementById(id); }
  function escapeHtml(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c])); }

  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const s = document.createElement("style");
    s.id = STYLE_ID; s.textContent = CSS + "\n    " + bandCss();
    document.head.appendChild(s);
  }

  function ensureChartJs() {
    if (window.Chart) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = "/assets/vendor/chart.js/4.4.1/chart.umd.js?v=4.4.1";
      s.integrity = "sha384-dug+JxfBvklEQdJ4AYuBBAIScUz0bVN73xpy273gcAwHjb3qI0fXmuYNaNfdyYJG";
      s.onload = resolve;
      s.onerror = () => reject(new Error("Chart.js failed to load"));
      document.head.appendChild(s);
    });
  }

  function setNotice(msg, isError) {
    const el = $("defi-health-notice");
    if (!el) return;
    if (!msg) { el.hidden = true; el.textContent = ""; return; }
    el.hidden = false;
    el.textContent = msg;
    el.className = "defi-health__notice" + (isError ? " defi-health__notice--err" : "");
  }

  // One rule per band, built from the shared table so this widget cannot
  // drift from the dashboard and the card the way it had.
  function bandCss() {
    var rules = window.DefiBands.BANDS.map(function (b) {
      return ".defi-health__band--" + b.key + "{color:" + b.color + "}";
    });
    rules.push(".defi-health__band--unknown{color:" + window.DefiBands.UNKNOWN.color + "}");
    return rules.join("\n    ");
  }

  function renderGauge(score) {
    const arc = $("defi-health-arc");
    if (!arc) return;
    // SVG arc length ≈ π * r ; here r=80 → ~251.3. We use stroke-dasharray to fill.
    const arcLength = 251.3;
    const pct = window.DefiBands.fraction(score);
    arc.style.strokeDasharray = (arcLength * pct).toFixed(1) + " " + arcLength.toFixed(1);
    arc.style.stroke = window.DefiBands.colorFor(score);
    $("defi-health-score").textContent = score;
  }

  function renderBreakdown(pillars) {
    const wrap = $("defi-health-breakdown");
    wrap.innerHTML = "";
    Object.entries(pillars).forEach(([key, p]) => {
      const meta = PILLAR_META[key] || { label: key, color: "#94a3b8" };
      const div = document.createElement("div");
      div.className = "defi-health__pillar";
      div.innerHTML =
        '<div class="defi-health__pillar-row">' +
          '<span class="defi-health__pillar-name">' + escapeHtml(meta.label) + '</span>' +
          '<span class="defi-health__pillar-weight">' + Math.round(p.weight * 100) + '% · ' + Math.round(p.value) + '/100</span>' +
        '</div>' +
        '<div class="defi-health__pillar-bar"><div class="defi-health__pillar-bar-fill" style="width:' + Math.max(0, Math.min(100, p.value)) + '%;background:' + meta.color + '"></div></div>' +
        '<div class="defi-health__pillar-finding">' + escapeHtml(p.finding || p.rationale || "") + '</div>' +
        (p.real === false ? '<span class="defi-health__pillar-unreal">No live data for this part — neutral baseline used</span>' : '');
      wrap.appendChild(div);
    });
  }

  function renderAdjustments(list) {
    const el = $("defi-health-adjustments");
    if (!list || !list.length) { el.hidden = true; return; }
    el.hidden = false;
    el.innerHTML = "<strong>Score adjustments</strong>" +
      list.map((a) => "<div>• " + escapeHtml(a) + "</div>").join("");
  }

  let chart = null;
  async function renderChart(history) {
    const empty = $("defi-health-trend-empty");
    if (!history || history.length < 2) {
      empty.hidden = false;
      if (chart) { chart.destroy(); chart = null; }
      return;
    }
    empty.hidden = true;
    await ensureChartJs();
    const canvas = $("defi-health-chart");
    if (chart) chart.destroy();
    chart = window.DefiCharts.construct(canvas, "trend", {
      type: "line",
      data: {
        labels: history.map((h) => new Date(h.computed_at).toLocaleDateString()),
        datasets: [{
          label: "Health Score",
          data: history.map((h) => h.score),
          borderColor: "#5b8cff",
          backgroundColor: "rgba(91,140,255,.15)",
          borderWidth: 2,
          tension: 0.3,
          fill: true,
          pointRadius: 3,
          pointHoverRadius: 5,
        }],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { display: false } },
        scales: {
          y: { suggestedMin: 300, suggestedMax: 850, ticks: { color: "#94a3b8" }, grid: { color: "rgba(148,163,184,.1)" } },
          x: { ticks: { color: "#94a3b8" }, grid: { display: false } },
        },
      },
    });
  }

  function setShareLink(score, band, wallet) {
    const a = $("defi-health-share");
    if (!a) return;
    const txt = "My DeFi Health Score is " + score + " (" + band + "). Get yours:";
    const u = "https://twitter.com/intent/tweet?text=" + encodeURIComponent(txt) +
              "&url=" + encodeURIComponent(window.location.origin + "/health-score/");
    a.href = u;
    a.hidden = false;
  }

  async function loadScore(wallet) {
    const base = (window.DEFI_RISK_WORKER_URL ?? "").replace(/\/$/, "");
    setNotice("Computing your DeFi Health Score across Aave, Uniswap V3, Snapshot, and Etherscan…");
    try {
      const { data } = await read(base + "/api/wallet-score?wallet=" + encodeURIComponent(wallet));
      if (!data.success) throw new Error(data.error || "compute failed");
      // #173: the current engine withholds a number for a wallet with no
      // on-chain footprint or when every source failed. Show that, not a gauge.
      if (data.scored === false || typeof data.score !== "number") {
        $("defi-health-body").hidden = true;
        setNotice(data.explanation || (data.reason === "data_unavailable"
          ? "None of our data sources answered for this wallet, so no score was computed. Try again later."
          : "This wallet has no on-chain history yet, so there is nothing to score."));
        return;
      }
      // #820: a price feed has stopped, so this is not a current score.
      if (data.current_score_hold) {
        $("defi-health-body").hidden = true;
        setNotice("Current scores are paused because a price feed has stopped. Your score history is unaffected. Try again later.");
        return;
      }
      setNotice(null);
      $("defi-health-body").hidden = false;
      renderGauge(data.score);
      // Derived from the score, like every other surface — the persisted
      // score_band is not consulted, so a stale one cannot contradict the
      // number beside it. .defi-health__band already uppercases in CSS.
      const meta = window.DefiBands.forScore(data.score);
      const bandEl = $("defi-health-band");
      bandEl.textContent = meta.glyph + " " + meta.label;
      bandEl.className = "defi-health__band defi-health__band--" + meta.key;
      renderBreakdown(data.pillars);
      renderAdjustments(data.adjustments);
      loadHistory(base, wallet).then(renderChart);
      $("defi-health-methodology").textContent = data.methodology || "";
      // `band` was never defined here, so every successful render threw at
      // this line and the widget reported "Couldn't compute score".
      setShareLink(data.score, meta.label, wallet);
      // Anonymized telemetry (no-op unless the user opted in via the consent banner).
      if (window.DefiIntel) window.DefiIntel.log("score_render", { defiScore: data.score, metadata: { band: meta.key } });
      if (!data.scan_scope || !data.scan_scope.persisted) {
        // Surface, but don't block: a partial scan is never stored.
        const note = $("defi-health-notice");
        note.hidden = false;
        note.className = "defi-health__notice";
        note.textContent = data.status === "partial"
          ? "Some data sources did not answer, so this score is incomplete and is not added to the history."
          : "This score was not added to the history.";
      }
    } catch (e) {
      console.warn("[health-score] not scored:", e);
      setNotice("The score could not be computed just now. Try again in a few minutes.", true);
    }
  }

  async function read(url) {
    const res = await fetch(url);
    return { ok: res.ok, data: await res.json() };
  }

  // The trend is extra: when it cannot be read, the score still shows.
  async function loadHistory(base, wallet) {
    try {
      const { ok, data } = await read(base + "/api/health-score/" + encodeURIComponent(wallet) + "/history?days=30");
      return (ok && data.history) || [];
    } catch (e) { return []; }
  }

  function setConnectedUI(addr) {
    $("defi-health-wallet").hidden = !addr;
    $("defi-health-wallet").textContent = addr ? "Connected: " + addr : "";
    $("defi-health-connect").hidden = !!addr;
    $("defi-health-refresh").hidden = !addr;
  }

  function init() {
    if (!$("defi-health")) return;
    injectStyle();

    $("defi-health-connect").addEventListener("click", async () => {
      if (!window.DefiWallet) { setNotice("Wallet module not loaded.", true); return; }
      const addr = await window.DefiWallet.connect();
      if (!addr) return;
      setConnectedUI(addr);
      loadScore(addr);
    });
    $("defi-health-refresh").addEventListener("click", () => {
      if (window.DefiWallet && window.DefiWallet.address) loadScore(window.DefiWallet.address);
    });

    if (window.DefiWallet && window.DefiWallet.address) {
      setConnectedUI(window.DefiWallet.address);
      loadScore(window.DefiWallet.address);
    }
    document.addEventListener("defi:wallet-changed", (e) => {
      const addr = e.detail && e.detail.wallet;
      setConnectedUI(addr);
      if (addr) loadScore(addr);
      else $("defi-health-body").hidden = true;
    });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
