/* DeFi Scoring – portfolio-rwa-exposure.js
 *
 * Module 8 — Portfolio RWA Exposure Aggregator.
 * Aggregates the user's full RWA holdings across protocols and computes a
 * portfolio-level risk score, diversification map, asset-class concentration,
 * issuer concentration (HHI), and cross-asset correlation matrix.
 *
 * Data (#122):
 *  - Connected wallet: only the holdings rwa-asset-score.js detected. A holding
 *    with no observed value is `unpriced`: listed and counted, excluded from
 *    totals, weights, HHI and the score. An issuer with no curated profile is
 *    unassigned and excluded from the risk average. No value is invented and
 *    an empty portfolio has no score.
 *  - No wallet: a sample portfolio, marked as such on every card, published
 *    with status `demo` so it never enters a real report.
 *
 * Public API:
 *   window.DefiPortfolioRWA.render()        -> Promise<void>
 *   window.DefiPortfolioRWA.refresh()       -> Promise<void>
 *   window.DefiPortfolioRWA.compute(input)  -> typed result (pure; input = { wallet, scan })
 *   window.DefiPortfolioRWA.result()        -> last typed result
 */
(function () {
  if (window.DefiPortfolioRWA) return;

  // -------- Per-issuer profile (composite score + class + correlation) --
  // Composite score is the average we'd expect from Modules 3–7 combined.
  // assetClass categorizes the issuer's product. correlationToBTC is the
  // 90-day correlation reused for the cross-asset matrix.
  const ISSUER_PROFILE = {
    "BlackRock / Securitize": { compositeScore: 815, assetClass: "Tokenized Treasury", correlationToBTC: 0.12 },
    "Ondo Finance":           { compositeScore: 770, assetClass: "Tokenized Treasury", correlationToBTC: 0.30 },
    "Circle":                 { compositeScore: 800, assetClass: "Stablecoin",          correlationToBTC: 0.05 },
    "Paxos":                  { compositeScore: 790, assetClass: "Stablecoin",          correlationToBTC: 0.06 },
    "Tether":                 { compositeScore: 615, assetClass: "Stablecoin",          correlationToBTC: 0.20 },
    "Franklin":               { compositeScore: 815, assetClass: "Tokenized Treasury", correlationToBTC: 0.08 },
    "WisdomTree":             { compositeScore: 785, assetClass: "Tokenized Treasury", correlationToBTC: 0.14 },
    "MakerDAO / Sky":         { compositeScore: 720, assetClass: "Stablecoin / Yield",  correlationToBTC: 0.42 },
    "Centrifuge":             { compositeScore: 595, assetClass: "Private Credit",      correlationToBTC: 0.72 },
    "Maple":                  { compositeScore: 660, assetClass: "Private Credit",      correlationToBTC: 0.55 },
  };
  // No fallback profile: an issuer not in the table is unassigned (#122).
  const PROFILE_SOURCE = "curated-dossier";
  const MODEL_VERSION = "portfolio-rwa-2";
  // Share of holdings (by count) that must be priced and assigned before a
  // portfolio score or concentration figure is shown. Placeholder pending
  // baseline measurement (#122); risk-research review.
  const MIN_COUNT_COVERAGE = 0.5;

  // Sample portfolio shown ONLY when no wallet is connected.
  const DEMO_HOLDINGS = [
    { asset: "BUIDL",  issuer: "BlackRock / Securitize", value: 124000 },
    { asset: "OUSG",   issuer: "Ondo Finance",            value:  87000 },
    { asset: "USDC",   issuer: "Circle",                  value:  62000 },
    { asset: "sUSDS",  issuer: "MakerDAO / Sky",          value:  41000 },
    { asset: "Centrifuge Pool", issuer: "Centrifuge",     value:  32000 },
  ];

  let chartDiversification = null;
  let chartCorrelation = null;
  let inflight = null;
  let lastResult = null;

  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c])); }

  function matchIssuerKey(issuerLike) {
    if (!issuerLike) return null;
    const s = issuerLike.toLowerCase();
    for (const k of Object.keys(ISSUER_PROFILE)) {
      const ks = k.toLowerCase();
      const tokens = ks.split(/[^a-z0-9]+/).filter(Boolean);
      if (tokens.some((t) => t.length > 3 && s.includes(t))) return k;
      if (s.split(/[^a-z0-9]+/).some((t) => t.length > 3 && ks.includes(t))) return k;
    }
    return null;
  }

  function gradeFor(score) { return globalThis.DefiRwaGrades.gradeOf(score); }
  function tierFor(score) { return globalThis.DefiRwaGrades.tierOf(score); }
  function color(score) { return globalThis.DefiRwaGrades.colorOf(score, ["#2bd4a4", "#5b8cff", "#f5b042", "#fc6464"]); }
  function fmtUsd(v) {
    if (v >= 1e9) return "$" + (v / 1e9).toFixed(2) + "B";
    if (v >= 1e6) return "$" + (v / 1e6).toFixed(2) + "M";
    if (v >= 1e3) return "$" + (v / 1e3).toFixed(0) + "k";
    return "$" + Math.round(v);
  }

  // -------- portfolio math ----------------------------------------------
  // Scan state: rwa-asset-score.js (#121) publishes window.DefiRWAScore.walletScan
  // = { status, rows, as_of }. Older builds only set walletAssets: absent means
  // the scan has not run yet, an array is the scan's own answer.
  function readScan() {
    const m = window.DefiRWAScore;
    if (m && m.walletScan && typeof m.walletScan === "object") return m.walletScan;
    if (m && Array.isArray(m.walletAssets)) {
      return { status: m.walletAssets.length ? "observed" : "observed_zero", rows: m.walletAssets, as_of: null };
    }
    return { status: "pending", rows: [] };
  }

  function holdingValue(a) {
    // Only an observed USD value counts. A raw balance is not a dollar value.
    return typeof a.value_usd === "number" && isFinite(a.value_usd) && a.value_usd >= 0 ? a.value_usd
         : typeof a.value === "number" && isFinite(a.value) && a.value >= 0 ? a.value
         : null;
  }

  function compute(input) {
    const wallet = input && input.wallet ? String(input.wallet) : null;
    const scan = (input && input.scan) || { status: "pending", rows: [] };
    const base = { model_version: MODEL_VERSION, source: wallet ? "wallet" : "demo",
      walletShort: wallet ? wallet.slice(0, 6) + "…" + wallet.slice(-4) : null, currency: "USD" };

    let rows;
    if (!wallet) {
      rows = DEMO_HOLDINGS.map((h) => ({ asset: h.asset, issuer: h.issuer, value: h.value, rowStatus: "demo" }));
    } else if (scan.status === "pending" || scan.status === "unavailable" || scan.status === "insufficient") {
      return Object.assign(base, { status: scan.status, reason: scan.reason || (scan.status === "pending" ? "scan_pending" : "scan_failed"),
        holdings: [], score: null, grade: null, tier: null, totalValue: null, numAssets: 0,
        pricedCount: 0, unpricedCount: 0, unassignedCount: 0 });
    } else {
      rows = (scan.rows || []).map((a) => {
        const v = holdingValue(a);
        return { asset: a.symbol || a.asset || a.name || "RWA", issuer: a.issuer || null, value: v,
          rowStatus: v == null ? "unpriced" : (v === 0 ? "observed_zero" : "observed") };
      });
      if (!rows.length) {
        return Object.assign(base, { status: "observed_zero", reason: "no_rwa_holdings",
          holdings: [], score: null, grade: null, tier: null, totalValue: 0, numAssets: 0,
          pricedCount: 0, unpricedCount: 0, unassignedCount: 0, as_of: scan.as_of || null });
      }
    }

    const holdings = rows.map((h) => {
      const key = matchIssuerKey(h.issuer);
      return Object.assign({}, h, { issuerKey: key, profile: key ? ISSUER_PROFILE[key] : null });
    });
    const priced = holdings.filter((h) => h.value != null);
    const basis = priced.filter((h) => h.profile);       // priced AND assigned
    const pricedValue = priced.reduce((s, h) => s + h.value, 0);
    const basisValue = basis.reduce((s, h) => s + h.value, 0);
    const out = Object.assign(base, {
      holdings,
      numAssets: holdings.length,
      pricedCount: priced.length,
      unpricedCount: holdings.filter((h) => h.value == null).length,
      unassignedCount: holdings.filter((h) => !h.profile).length,
      totalValue: pricedValue,
      coverage_by_count: Number((basis.length / holdings.length).toFixed(4)),
      coverage_by_value: pricedValue > 0 ? Number((basisValue / pricedValue).toFixed(4)) : null,
      basisCount: basis.length,
      as_of: scan.as_of || null,
    });

    // Breakdowns over priced holdings only.
    out.issuerBreakdown = {};
    out.classBreakdown = {};
    priced.forEach((h) => {
      const ik = h.issuerKey || ("Unassigned · " + (h.issuer || h.asset));
      out.issuerBreakdown[ik] = (out.issuerBreakdown[ik] || 0) + h.value;
      const ck = h.profile ? h.profile.assetClass : "Unassigned";
      out.classBreakdown[ck] = (out.classBreakdown[ck] || 0) + h.value;
    });

    const enough = basis.length > 0 && basisValue > 0 && out.coverage_by_count >= MIN_COUNT_COVERAGE;
    if (!enough) {
      Object.assign(out, { score: null, grade: null, tier: null, hhi: null, weightedRisk: null,
        diversificationBonus: null,
        status: wallet ? "insufficient" : "demo",
        reason: !priced.length ? "all_holdings_unpriced" : !basis.length ? "no_assigned_issuer" : "coverage_below_minimum" });
      return out;
    }

    // Score from the evidenced basis only (same formula as before).
    const weightedRisk = basis.reduce((s, h) => s + h.value * h.profile.compositeScore, 0) / basisValue;
    const distinctIssuers = new Set(basis.map((h) => h.issuerKey)).size;
    const distinctClasses = new Set(basis.map((h) => h.profile.assetClass)).size;
    const shares = {};
    basis.forEach((h) => { shares[h.issuerKey] = (shares[h.issuerKey] || 0) + h.value; });
    const hhi = Object.values(shares).reduce((s, v) => s + Math.pow((v / basisValue) * 100, 2), 0);
    const issuerBonus = Math.min(60, distinctIssuers * 15);
    const classBonus  = Math.min(30, distinctClasses * 12);
    const hhiPenalty  = hhi > 5000 ? Math.min(80, Math.floor((hhi - 5000) / 50)) : 0;
    const diversificationBonus = issuerBonus + classBonus - hhiPenalty;
    const score = Math.min(850, Math.max(300, Math.floor(weightedRisk + diversificationBonus)));
    const complete = basis.length === holdings.length;
    return Object.assign(out, {
      score, grade: gradeFor(score), tier: tierFor(score),
      weightedRisk: Math.floor(weightedRisk), diversificationBonus, issuerBonus, classBonus, hhiPenalty,
      hhi: Math.floor(hhi), distinctIssuers, distinctClasses,
      status: wallet ? (complete ? "observed" : "partial") : "demo",
      reason: wallet ? (complete ? null : (out.unpricedCount ? "unpriced_holdings_excluded" : "unassigned_issuers_excluded")) : "sample_portfolio",
    });
  }

  /** The typed result #120's report snapshot reads (never scraped). */
  function toReportResult(p) {
    return {
      status: p.status === "pending" ? "unavailable" : p.status,
      value: p.score,
      as_of: p.as_of || null,
      source: p.source === "demo" ? null : "wallet-scan+" + PROFILE_SOURCE,
      model_version: MODEL_VERSION,
      coverage: p.coverage_by_count == null ? null : p.coverage_by_count,
      reason: p.status === "observed" ? null : (p.reason || p.status),
    };
  }

  // -------- rendering ----------------------------------------------------
  function renderShell(container) {
    container.innerHTML = `
      <div class="defi-card" style="text-align:center;padding:30px 20px">
        <div class="defi-empty" style="border:none;padding:0">Aggregating your RWA holdings across protocols…</div>
      </div>`;
  }

  const DEMO_CHIP = `<span class="defi-chip" data-demo-mark style="background:rgba(245,176,66,.14);color:#f5b042;border-color:rgba(245,176,66,.4)">Sample data · not a wallet</span>`;

  function stateCard(title, body) {
    return `
      <div class="defi-card" style="text-align:center;padding:30px 20px" data-portfolio-state>
        <div class="defi-card__title" style="justify-content:center">${esc(title)}</div>
        <div style="font-size:13px;color:var(--defi-text-dim);margin-top:10px;line-height:1.6">${body}</div>
        <button id="portfolio-refresh-btn" class="defi-btn defi-btn--ghost" type="button" style="margin-top:14px;font-size:12px">Refresh</button>
      </div>`;
  }

  function buildHtml(p) {
    const demo = p.source === "demo";
    const mark = demo ? DEMO_CHIP : "";
    if (p.status === "pending") {
      return stateCard("Waiting for the wallet scan", "Holdings appear once the RWA wallet scan has answered. No score is shown until then.");
    }
    if (p.status === "unavailable" || (p.status === "insufficient" && !p.holdings.length)) {
      return stateCard("Wallet scan unavailable",
        "The RWA holdings of " + esc(p.walletShort) + " could not be read (" + esc(p.reason) + "). This is not the same as holding nothing; no score is shown.");
    }
    if (p.status === "observed_zero") {
      return stateCard("No RWA holdings detected",
        "The scan of " + esc(p.walletShort) + " found none of the RWA tokens we track. There is nothing to aggregate, so there is no portfolio score.");
    }

    const hasScore = p.score != null;
    const c = hasScore ? color(p.score) : "var(--defi-text-dim)";
    const sourceBadge = demo ? DEMO_CHIP
      : `<span class="defi-chip" style="background:rgba(43,212,164,.12);color:#2bd4a4;border-color:rgba(43,212,164,.3)">Connected wallet · ${esc(p.walletShort)}</span>`;
    const withheldWhy = {
      all_holdings_unpriced: "No detected holding has an observed value yet, so weights cannot be computed.",
      no_assigned_issuer: "None of the priced holdings has a researched issuer profile.",
      coverage_below_minimum: "Too few holdings are both priced and assigned to an issuer profile.",
    }[p.reason] || "Not enough evidence.";

    const factsRow = (label, value, valueColor) => `
      <div style="display:flex;justify-content:space-between;gap:12px;padding:10px 0;border-bottom:1px solid rgba(148,163,184,.1)">
        <span style="font-size:13px;color:var(--defi-text-dim)">${esc(label)}</span>
        <strong style="font-size:13px;${valueColor ? "color:" + valueColor : ""}">${esc(value)}</strong>
      </div>`;
    const breakdownRow = (label, value, totalValue, accent) => {
      const pct = totalValue > 0 ? (value / totalValue) * 100 : 0;
      return `
        <div style="margin-bottom:10px">
          <div style="display:flex;justify-content:space-between;font-size:12px;color:var(--defi-text-dim);margin-bottom:4px">
            <span>${esc(label)}</span><span>${fmtUsd(value)} · ${pct.toFixed(1)}%</span>
          </div>
          <div style="height:6px;background:rgba(148,163,184,.15);border-radius:999px;overflow:hidden">
            <div style="height:100%;width:${pct}%;background:${accent};border-radius:999px"></div>
          </div>
        </div>`;
    };
    const classRows = Object.entries(p.classBreakdown)
      .sort((a, b) => b[1] - a[1])
      .map(([cls, v], i) => breakdownRow(cls, v, p.totalValue, ["#2bd4a4","#5b8cff","#8a5cff","#22d3ee","#f5b042","#fc6464"][i % 6]))
      .join("") || `<div style="font-size:12px;color:var(--defi-text-dim)">No priced holdings to break down.</div>`;

    const basisNote = p.basisCount < p.numAssets
      ? `Computed on ${p.basisCount} of ${p.numAssets} holdings (priced and assigned to an issuer profile).` : "";
    const hhiText = p.hhi == null ? "withheld" : p.hhi + " · " + (p.hhi < 1500 ? "Diversified" : p.hhi < 2500 ? "Moderate" : p.hhi < 5000 ? "Concentrated" : "Highly concentrated");
    const hhiColor = p.hhi == null ? null : p.hhi < 1500 ? "#2bd4a4" : p.hhi < 2500 ? "#5b8cff" : p.hhi < 5000 ? "#f5b042" : "#fc6464";

    const scoreBlock = hasScore ? `
          <div style="font-size:64px;font-weight:800;line-height:1;color:${c};margin-top:18px" data-portfolio-score>${p.score}</div>
          <div style="font-size:28px;font-weight:700;margin-top:4px">${p.grade}</div>
          <div style="display:inline-block;margin-top:14px;padding:6px 14px;border-radius:999px;font-size:13px;font-weight:600;background:${c}22;color:${c}">${p.tier}</div>
          ${p.status === "partial" ? `<div style="margin-top:8px;font-size:12px;color:#f5b042">Partial · ${esc(basisNote)}</div>` : ""}` : `
          <div style="font-size:22px;font-weight:700;margin-top:18px" data-portfolio-score-withheld>Score withheld</div>
          <div style="font-size:12px;color:var(--defi-text-dim);margin-top:8px;line-height:1.5">${esc(withheldWhy)}</div>`;

    return `
      <div class="defi-grid" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,280px),1fr));gap:18px;margin-bottom:18px">

        <div class="defi-card" style="text-align:center;min-width:0">
          <div class="defi-card__title" style="display:flex;justify-content:space-between;align-items:center">
            <span>Portfolio RWA Risk</span>
            <button id="portfolio-refresh-btn" class="defi-btn defi-btn--ghost" type="button" style="font-size:12px;padding:4px 10px">Refresh</button>
          </div>
          ${scoreBlock}
          <div style="margin-top:14px;display:flex;gap:6px;justify-content:center;flex-wrap:wrap">${sourceBadge}</div>
          <div style="margin-top:12px;font-size:12px;color:var(--defi-text-dim)">Total RWA exposure (priced, USD): <strong style="color:var(--defi-text)" data-portfolio-total>${fmtUsd(p.totalValue)}</strong>
            · <span data-portfolio-unpriced>unpriced: ${p.unpricedCount}</span></div>
        </div>

        <div class="defi-card" style="min-width:0">
          <div class="defi-card__title">📦 Diversification map ${mark}</div>
          <div style="height:240px;margin-top:10px;position:relative"><canvas id="portfolio-diversification-chart"></canvas></div>
        </div>

        <div class="defi-card" style="min-width:0">
          <div class="defi-card__title">📊 Portfolio stats ${mark}</div>
          <div style="margin-top:8px">
            ${factsRow("Holdings", p.numAssets + " RWA assets")}
            ${factsRow("Priced", p.pricedCount + " · unpriced " + p.unpricedCount, p.unpricedCount ? "#f5b042" : null)}
            ${factsRow("Unassigned issuers", p.unassignedCount, p.unassignedCount ? "#f5b042" : null)}
            ${factsRow("Weighted risk score", p.weightedRisk == null ? "withheld" : p.weightedRisk)}
            ${factsRow("Diversification bonus", p.diversificationBonus == null ? "withheld" : (p.diversificationBonus >= 0 ? "+" : "") + p.diversificationBonus + " pts", p.diversificationBonus == null ? null : p.diversificationBonus >= 0 ? "#2bd4a4" : "#fc6464")}
            ${factsRow("Concentration (HHI)", hhiText, hhiColor)}
          </div>
          ${basisNote ? `<div style="font-size:11px;color:var(--defi-text-dim);margin-top:8px">${esc(basisNote)}</div>` : ""}
        </div>

      </div>

      <div class="defi-grid" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,320px),1fr));gap:18px;margin-bottom:18px">
        <div class="defi-card" style="min-width:0">
          <div class="defi-card__title">Asset-class breakdown ${mark}</div>
          <div style="margin-top:14px">${classRows}</div>
        </div>

        <div class="defi-card" style="min-width:0">
          <div class="defi-card__title">Cross-asset correlation to BTC ${mark}</div>
          <div style="height:260px;margin-top:10px"><canvas id="portfolio-correlation-chart"></canvas></div>
        </div>
      </div>

      <div class="defi-card">
        <div class="defi-card__title">Holdings detail ${mark}</div>
        <div style="overflow-x:auto;margin-top:8px">
          <table style="width:100%;border-collapse:collapse;font-size:13px">
            <thead>
              <tr style="text-align:left;color:var(--defi-text-dim);font-size:11px;text-transform:uppercase;letter-spacing:.06em">
                <th style="padding:8px 10px;border-bottom:1px solid rgba(148,163,184,.15)">Asset</th>
                <th style="padding:8px 10px;border-bottom:1px solid rgba(148,163,184,.15)">Issuer</th>
                <th style="padding:8px 10px;border-bottom:1px solid rgba(148,163,184,.15)">Class</th>
                <th style="padding:8px 10px;border-bottom:1px solid rgba(148,163,184,.15);text-align:right">Value (USD)</th>
                <th style="padding:8px 10px;border-bottom:1px solid rgba(148,163,184,.15);text-align:right">Score</th>
                <th style="padding:8px 10px;border-bottom:1px solid rgba(148,163,184,.15);text-align:right">BTC corr.</th>
              </tr>
            </thead>
            <tbody>
              ${p.holdings.map((h) => {
                const pr = h.profile;
                const sc = pr ? color(pr.compositeScore) : "var(--defi-text-dim)";
                return `
                  <tr data-holding-status="${esc(h.rowStatus)}">
                    <td style="padding:10px;border-bottom:1px solid rgba(148,163,184,.08);font-weight:600">${esc(h.asset)}</td>
                    <td style="padding:10px;border-bottom:1px solid rgba(148,163,184,.08);color:var(--defi-text-dim)">${pr ? esc(h.issuerKey) : "Unassigned" + (h.issuer ? " (" + esc(h.issuer) + ")" : "")}</td>
                    <td style="padding:10px;border-bottom:1px solid rgba(148,163,184,.08);color:var(--defi-text-dim)">${pr ? esc(pr.assetClass) : "—"}</td>
                    <td style="padding:10px;border-bottom:1px solid rgba(148,163,184,.08);text-align:right">${h.value == null ? "unpriced" : fmtUsd(h.value)}</td>
                    <td style="padding:10px;border-bottom:1px solid rgba(148,163,184,.08);text-align:right;color:${sc};font-weight:700">${pr ? pr.compositeScore + " · " + gradeFor(pr.compositeScore) : "not rated"}</td>
                    <td style="padding:10px;border-bottom:1px solid rgba(148,163,184,.08);text-align:right">${pr ? pr.correlationToBTC.toFixed(2) : "—"}</td>
                  </tr>`;
              }).join("")}
            </tbody>
          </table>
        </div>
        <div style="margin-top:12px;font-size:11px;color:var(--defi-text-dim);line-height:1.5">
          Portfolio score = value-weighted average of curated per-issuer composite scores over holdings that are both priced
          and assigned to an issuer profile, plus diversification bonuses for distinct issuers (+15 each, cap +60) and asset
          classes (+12 each, cap +30), minus a Herfindahl–Hirschman concentration penalty when HHI > 5000. Unpriced holdings
          are listed and excluded from totals, weights and HHI; holdings whose issuer has no profile are unassigned and not
          rated. The score is withheld when fewer than ${Math.round(MIN_COUNT_COVERAGE * 100)}% of holdings can be used.
          Values are USD. With no wallet connected the page shows a sample portfolio, not your holdings.
          Not investment advice. Full methodology in /methodology/.
        </div>
      </div>`;
  }

  // Attach the alternative before attempting Chart.js. On failure or when
  // there is nothing to plot, remove the sized wrapper as well as the blank
  // canvas so the expanded table is the presentation.
  function drawWithTable(canvas, spec, config, shouldDraw) {
    const tables = window.DefiChartTable;
    tables.attach(canvas, spec);
    if (shouldDraw && typeof Chart !== "undefined") {
      try { return new Chart(canvas, config); }
      catch (err) { console.warn("[portfolio-rwa-exposure] chart unavailable:", err); }
    }
    tables.fallback(canvas);
    canvas.parentElement.style.display = "none";
    return null;
  }

  function renderDiversificationChart(portfolio) {
    const canvas = document.getElementById("portfolio-diversification-chart");
    if (!canvas) return;
    if (chartDiversification) { try { chartDiversification.destroy(); } catch (_) {} chartDiversification = null; }
    const holdings = portfolio.holdings.filter((h) => h.value != null);
    const totalValue = portfolio.totalValue;
    const labels = holdings.map((h) => h.asset);
    const values = holdings.map((h) => h.value);
    const sample = portfolio.source === "demo";
    const palette = ["#2bd4a4", "#5b8cff", "#8a5cff", "#22d3ee", "#f5b042", "#fc6464", "#a3e635", "#f472b6"];
    chartDiversification = drawWithTable(canvas, {
      title: "Diversification map",
      summary: (sample ? "Sample data, not your wallet. " : "") +
        holdings.length + " priced holding(s); " + portfolio.unpricedCount +
        " unpriced holding(s) excluded. " +
        (totalValue > 0 ? "Shares are of the priced USD total." : "No positive priced total; shares unavailable."),
      unit: "USD and % of priced total",
      asOf: sample ? null : portfolio.as_of,
      universe: sample ? "Sample data · date unavailable" : portfolio.as_of ? null : "Scan date unavailable",
      columns: [
        { key: "asset", label: "Asset", rowHeader: true },
        { key: "value", label: "Value", unit: "USD", numeric: true },
        { key: "share", label: "Share", unit: "%", numeric: true },
      ],
      rows: labels.map((asset, i) => ({
        asset, value: values[i], share: totalValue > 0 ? values[i] / totalValue * 100 : null,
      })),
      empty: "No priced holdings to show.",
    }, {
      type: "doughnut",
      data: {
        labels,
        datasets: [{
          data: values,
          backgroundColor: holdings.map((_, i) => palette[i % palette.length]),
          borderColor: "rgba(15,23,42,0.6)",
          borderWidth: 2,
        }],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        cutout: "60%",
        plugins: {
          legend: { position: "bottom", labels: { color: "#cbd5e1", boxWidth: 10, font: { size: 11 } } },
          tooltip: {
            callbacks: {
              label: (ctx) => {
                const v = ctx.parsed;
                const pct = totalValue ? ((v / totalValue) * 100).toFixed(1) : "0";
                return `${ctx.label}: ${fmtUsd(v)} (${pct}%)`;
              },
            },
          },
        },
      },
    }, totalValue > 0);
  }

  function renderCorrelationChart(portfolio) {
    const canvas = document.getElementById("portfolio-correlation-chart");
    if (!canvas) return;
    if (chartCorrelation) { try { chartCorrelation.destroy(); } catch (_) {} chartCorrelation = null; }
    const enriched = portfolio.holdings.filter((h) => h.profile);
    const labels = enriched.map((h) => h.asset);
    const values = enriched.map((h) => h.profile.correlationToBTC);
    const sample = portfolio.source === "demo";
    chartCorrelation = drawWithTable(canvas, {
      title: "Cross-asset correlation to BTC",
      summary: (sample ? "Sample data, not your wallet. " : "") +
        enriched.length + " holding(s) with a curated issuer profile; " + portfolio.unassignedCount +
        " unassigned holding(s) excluded. These are curated 90-day correlation estimates, not live measurements.",
      unit: "Correlation coefficient (unitless)",
      universe: "Curated issuer profiles · measurement date unavailable",
      columns: [
        { key: "asset", label: "Asset", rowHeader: true },
        { key: "correlation", label: "BTC correlation", numeric: true },
      ],
      rows: labels.map((asset, i) => ({ asset, correlation: values[i] })),
      empty: "No holdings with a curated issuer profile.",
    }, {
      type: "bar",
      data: {
        labels,
        datasets: [{
          label: "BTC correlation",
          data: values,
          backgroundColor: enriched.map((h) => {
            const c = h.profile.correlationToBTC;
            return c <= 0.20 ? "#2bd4a4" : c <= 0.40 ? "#5b8cff" : c <= 0.60 ? "#f5b042" : "#fc6464";
          }),
          borderRadius: 6,
        }],
      },
      options: {
        indexAxis: "y",
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { display: false } },
        scales: {
          x: { ticks: { color: "#94a3b8" }, grid: { color: "rgba(148,163,184,.08)" }, min: 0, max: 1 },
          y: { ticks: { color: "#cbd5e1", font: { size: 11 } }, grid: { display: false } },
        },
      },
    }, values.length > 0);
  }

  // -------- public render ------------------------------------------------
  async function render(force) {
    const container = document.getElementById("portfolio-rwa-exposure-container");
    if (!container) return;
    if (inflight && !force) return inflight;

    renderShell(container);

    inflight = (async () => {
      try {
        const wallet = (window.DefiWallet && window.DefiWallet.address) || window.userWallet || null;
        const portfolio = compute({ wallet, scan: wallet ? readScan() : null });
        lastResult = portfolio;
        container.innerHTML = buildHtml(portfolio);
        if (window.DefiRwaReport) {
          try { window.DefiRwaReport.publishModule("portfolioAggregate", toReportResult(portfolio)); } catch (_) {}
        }

        const btn = document.getElementById("portfolio-refresh-btn");
        if (btn) btn.addEventListener("click", () => render(true));
        renderDiversificationChart(portfolio);
        renderCorrelationChart(portfolio);
      } catch (err) {
        console.warn("[portfolio-rwa-exposure] render failed:", err);
        lastResult = null;
        if (window.DefiRwaReport) {
          try { window.DefiRwaReport.publishModule("portfolioAggregate", { status: "unavailable", reason: "render_failed" }); } catch (_) {}
        }
        container.innerHTML = `
          <div class="defi-card" style="text-align:center;padding:30px 20px">
            <div style="color:#fca5a5;font-size:14px">Could not aggregate portfolio data right now.</div>
            <div style="font-size:12px;color:var(--defi-text-dim);margin-top:8px">${esc(err && err.message || String(err))}</div>
          </div>`;
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  }

  function init() {
    if (!document.getElementById("portfolio-rwa-exposure-container")) return;
    render(false);
    // Re-render whenever Module 1 finishes scanning the wallet (so we pick up
    // the freshly detected holdings) and on wallet change.
    window.addEventListener("defi:rwa:issuer", () => render(true));
    if (window.DefiWallet && typeof window.DefiWallet.on === "function") {
      window.DefiWallet.on("change", () => render(true));
    }
  }

  window.DefiPortfolioRWA = {
    render: () => render(false), refresh: () => render(true),
    compute, result: () => lastResult, toReportResult,
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
