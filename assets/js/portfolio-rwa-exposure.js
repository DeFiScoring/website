/* DeFi Scoring – portfolio-rwa-exposure.js
 *
 * Module 8 — Portfolio RWA Exposure Aggregator.
 * Adds up the tracked RWA tokens in the visitor's wallet: value, asset class,
 * issuer concentration (HHI) and, for issuers with a dated profile, a
 * portfolio-level risk score and a cross-asset correlation chart.
 *
 * Data (#122):
 *  - The wallet and its holdings come from rwa-asset-score.js, which every page
 *    loads before this file: DefiWallet.pageWallet() names the wallet, and
 *    DefiRWAScore.walletScan has its tracked tokens. A holding with no observed
 *    value is `unpriced`: listed and counted, excluded from totals, weights, HHI
 *    and the score. An issuer with no curated profile is unassigned and excluded
 *    from the risk average. No value is invented and an empty portfolio has no
 *    score. What could not be read is never reported as empty.
 *  - An issuer profile is used only when it has a review date and a source. With
 *    none, a wallet's values are shown and its score is withheld.
 *  - Signed out: a sample portfolio, marked as such on every card, published
 *    with status `demo` so it never enters a real report. It is never shown
 *    while the session is being checked, or once a wallet was shown.
 *
 * Public API:
 *   window.DefiPortfolioRWA.render()        -> Promise<void>
 *   window.DefiPortfolioRWA.refresh()       -> Promise<void>  reads the wallet again
 *   window.DefiPortfolioRWA.compute(input)  -> typed result (pure; input = { wallet, scan })
 *   window.DefiPortfolioRWA.result()        -> last typed result
 *   window.DefiPortfolioRWA.profiles        the issuer profiles
 */
(function () {
  if (window.DefiPortfolioRWA) return;
  const RWA = window.DefiRWAScoreLib;
  if (!RWA) {
    // Without the script that reads the wallet there is nothing to add up, and an empty page would not say so.
    const el = document.getElementById("portfolio-rwa-exposure-container");
    if (el && window.DefiStatus) {
      el.innerHTML = window.DefiStatus.block("error", { detail: "Part of this page did not load, so your wallet was not read. Reload the page to try again." });
    }
    return;
  }

  // -------- Per-issuer profile (composite score + class + correlation) --
  // Composite score is the average we'd expect from Modules 3–7 combined.
  // assetClass categorizes the issuer's product. correlationToBTC is the
  // 90-day correlation reused for the cross-asset matrix.
  // None has an `as_of` (ISO date) and a `source` yet, so only the sample
  // portfolio uses them: see isDated().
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

  // Sample portfolio shown ONLY to a visitor who is signed out.
  const DEMO_HOLDINGS = [
    { asset: "BUIDL",  issuer: "BlackRock / Securitize", value: 124000 },
    { asset: "OUSG",   issuer: "Ondo Finance",            value:  87000 },
    { asset: "USDC",   issuer: "Circle",                  value:  62000 },
    { asset: "sUSDS",  issuer: "MakerDAO / Sky",          value:  41000 },
    { asset: "Centrifuge Pool", issuer: "Centrifuge",     value:  32000 },
  ];

  const TITLE = "Your RWA exposure";
  let lastResult = null;
  let hadWallet = false;   // a wallet was shown on this page, so it never turns into the sample

  // The rule of the other research modules (rwa-research-record.js): a record
  // without a review date and a source rates nothing.
  function isDated(profile) {
    const at = profile && /^\d{4}-\d{2}-\d{2}$/.test(profile.as_of || "") ? Date.parse(profile.as_of + "T00:00:00Z") : NaN;
    return at <= Date.now() && typeof profile.source === "string" && profile.source.trim() !== "";
  }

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
  const fmtUsd = (v) => RWA.fmtValue(v);

  // -------- portfolio math ----------------------------------------------
  // Scan state: rwa-asset-score.js (#121) publishes window.DefiRWAScore.walletScan
  // = { status, wallet, rows, as_of }. It is null until the wallet has been read,
  // and names the wallet it was read for: until it is this one, nothing is known.
  // Older builds only set walletAssets: an array is then the scan's own answer.
  const PENDING = { status: "pending", rows: [] };
  function readScan(wallet) {
    const m = window.DefiRWAScore;
    const scan = m && m.walletScan;
    if (scan && typeof scan === "object") {
      return !("wallet" in scan) || String(scan.wallet).toLowerCase() === wallet.toLowerCase() ? scan : PENDING;
    }
    if (m && scan === undefined && Array.isArray(m.walletAssets)) {
      return { status: m.walletAssets.length ? "observed" : "observed_zero", rows: m.walletAssets, as_of: null };
    }
    return PENDING;
  }

  function holdingValue(a) {
    // Only an observed USD value counts. A raw balance is not a dollar value.
    return typeof a.value_usd === "number" && isFinite(a.value_usd) && a.value_usd >= 0 ? a.value_usd
         : typeof a.value === "number" && isFinite(a.value) && a.value >= 0 ? a.value
         : null;
  }

  /** The typed result when there are no holdings to add up, and why. */
  function noHoldings(wallet, status, reason, extra) {
    return Object.assign({ model_version: MODEL_VERSION, source: "wallet", walletShort: wallet ? RWA.shorten(wallet) : null, currency: "USD",
      status, reason, holdings: [], rated: false, score: null, grade: null, tier: null, totalValue: null, numAssets: 0,
      pricedCount: 0, unpricedCount: 0, unassignedCount: 0 }, extra);
  }

  function compute(input) {
    const wallet = input && input.wallet ? String(input.wallet) : null;
    const scan = (input && input.scan) || PENDING;
    const partial = scan.status === "partial";

    let rows;
    if (!wallet) {
      rows = DEMO_HOLDINGS.map((h) => ({ asset: h.asset, issuer: h.issuer, value: h.value, rowStatus: "demo" }));
    } else if (scan.status === "pending" || scan.status === "unavailable" || scan.status === "insufficient") {
      return noHoldings(wallet, scan.status, scan.reason || (scan.status === "pending" ? "scan_pending" : "scan_failed"));
    } else {
      rows = (scan.rows || []).map((a) => {
        const v = holdingValue(a);
        return { asset: a.symbol || a.asset || a.name || "RWA", issuer: a.issuer || null, category: a.category || null, value: v,
          amount: typeof a.amount === "number" && isFinite(a.amount) ? a.amount : null,
          rowStatus: v == null ? "unpriced" : (v === 0 ? "observed_zero" : "observed") };
      });
      if (!rows.length) {
        // Nothing found in a part of the wallet is not "nothing in the wallet".
        return partial ? noHoldings(wallet, "insufficient", "scan_incomplete", { as_of: scan.as_of || null })
          : noHoldings(wallet, "observed_zero", "no_rwa_holdings", { totalValue: 0, as_of: scan.as_of || null });
      }
    }

    const holdings = rows.map((h) => {
      const key = matchIssuerKey(h.issuer);
      const profile = key ? ISSUER_PROFILE[key] : null;
      return Object.assign({}, h, { issuerKey: key, profile: !wallet || isDated(profile) ? profile : null });
    });
    const priced = holdings.filter((h) => h.value != null);
    const basis = priced.filter((h) => h.profile);       // priced AND assigned
    const pricedValue = priced.reduce((s, h) => s + h.value, 0);
    const basisValue = basis.reduce((s, h) => s + h.value, 0);
    const out = {
      model_version: MODEL_VERSION, source: wallet ? "wallet" : "demo",
      walletShort: wallet ? RWA.shorten(wallet) : null, currency: "USD",
      holdings,
      rated: !wallet || Object.values(ISSUER_PROFILE).some(isDated),
      numAssets: holdings.length,
      pricedCount: priced.length,
      unpricedCount: holdings.filter((h) => h.value == null).length,
      unassignedCount: holdings.filter((h) => !h.issuerKey).length,
      totalValue: pricedValue,
      coverage_by_count: Number((basis.length / holdings.length).toFixed(4)),
      coverage_by_value: pricedValue > 0 ? Number((basisValue / pricedValue).toFixed(4)) : null,
      basisCount: basis.length,
      as_of: scan.as_of || null,
    };

    // Breakdowns over priced holdings only.
    out.issuerBreakdown = {};
    out.classBreakdown = {};
    priced.forEach((h) => {
      const ik = h.issuerKey || ("Unassigned · " + (h.issuer || h.asset));
      out.issuerBreakdown[ik] = (out.issuerBreakdown[ik] || 0) + h.value;
      const ck = h.category || (h.profile ? h.profile.assetClass : "Unassigned");
      out.classBreakdown[ck] = (out.classBreakdown[ck] || 0) + h.value;
    });

    const covers = (list) => list.length / holdings.length >= MIN_COUNT_COVERAGE && list.some((h) => h.value > 0);
    const enough = covers(basis);
    // How the value is spread over issuers follows from the wallet alone, so it
    // stands without a profile. With a score it is taken over the same holdings.
    const spread = enough ? basis : priced.filter((h) => h.issuer);
    out.hhi = covers(spread) ? Math.floor(concentration(spread)) : null;
    if (!enough) {
      return Object.assign(out, { score: null, grade: null, tier: null, weightedRisk: null,
        diversificationBonus: null,
        status: wallet ? "insufficient" : "demo",
        reason: !priced.length ? "all_holdings_unpriced" : basis.length ? "coverage_below_minimum"
          : priced.some((h) => h.issuerKey) ? "issuer_profiles_undated" : "no_assigned_issuer" });
    }

    // Score from the evidenced basis only (same formula as before).
    const weightedRisk = basis.reduce((s, h) => s + h.value * h.profile.compositeScore, 0) / basisValue;
    const distinctIssuers = new Set(basis.map((h) => h.issuerKey)).size;
    const distinctClasses = new Set(basis.map((h) => h.profile.assetClass)).size;
    const hhi = concentration(basis);
    const issuerBonus = Math.min(60, distinctIssuers * 15);
    const classBonus  = Math.min(30, distinctClasses * 12);
    const hhiPenalty  = hhi > 5000 ? Math.min(80, Math.floor((hhi - 5000) / 50)) : 0;
    const diversificationBonus = issuerBonus + classBonus - hhiPenalty;
    const score = Math.min(850, Math.max(300, Math.floor(weightedRisk + diversificationBonus)));
    const complete = basis.length === holdings.length && !partial;
    return Object.assign(out, {
      score, grade: gradeFor(score), tier: tierFor(score),
      weightedRisk: Math.floor(weightedRisk), diversificationBonus, issuerBonus, classBonus, hhiPenalty,
      distinctIssuers, distinctClasses,
      status: wallet ? (complete ? "observed" : "partial") : "demo",
      reason: !wallet ? "sample_portfolio" : complete ? null : partial ? "scan_incomplete"
        : out.unpricedCount ? "unpriced_holdings_excluded" : "unassigned_issuers_excluded",
    });
  }

  // Herfindahl–Hirschman index over issuers, 0–10,000.
  function concentration(list) {
    const total = list.reduce((s, h) => s + h.value, 0);
    const shares = {};
    list.forEach((h) => { const k = h.issuerKey || h.issuer; shares[k] = (shares[k] || 0) + h.value; });
    return Object.values(shares).reduce((s, v) => s + Math.pow((v / total) * 100, 2), 0);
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
  const DIM = "font-size:12px;color:var(--defi-text-dim);line-height:1.5";
  const DEMO_CHIP = `<span class="defi-chip" data-demo-mark style="background:rgba(245,176,66,.14);color:#f5b042;border-color:rgba(245,176,66,.4)">Sample data · not a wallet</span>`;

  function cardTitle(text, mark) { return `<h2 class="defi-card__title" style="margin-top:0">${text} ${mark || ""}</h2>`; }

  /** The whole page while there are no holdings to show: what is known, and what to do next. */
  function stateHtml(said) {
    // Where the block itself offers to try again, a second button would do the same.
    const title = said.state === "loading" ? "" : said.action && said.action.attr === "data-rwa-refresh"
      ? cardTitle(TITLE) : RWA.titleRow(TITLE, "portfolio-refresh-btn");
    return `<div class="defi-card" data-part="exposure" data-portfolio-state>${title}${RWA.blockHtml(said)}</div>`;
  }

  /** What to say above or instead of the holdings, as options for DefiStatus.block(); null when there is nothing to add. */
  function saidOf(page, scan, p) {
    if (p.source === "demo") {
      return { state: "demo", title: "Example portfolio", action: RWA.walletState(page).action,
        detail: "You are not signed in, so this page shows an example. Its holdings, scores and correlations are invented, and none of them rates the issuers named. Sign in to see the tracked tokens in your own wallet." };
    }
    if (page.wallet && p.status === "pending") {
      return { state: "loading", title: TITLE, detail: `Waiting for the wallet scan of ${p.walletShort}.` };
    }
    const words = RWA.walletState(page, scan);
    if (page.status === "checking") words.title = TITLE;
    if (words && words.state === "no-holdings") words.action = { label: "See the tracked tokens", href: "/dashboard/rwa-asset-score/" };
    return words;
  }

  const WITHHELD = {
    all_holdings_unpriced: "None of these tokens has a price, so their weights cannot be computed.",
    issuer_profiles_undated: "The issuer profiles behind this score have no review date or source yet. They are under review.",
    no_assigned_issuer: "None of the priced holdings has a researched issuer profile.",
    coverage_below_minimum: "Too few holdings are both priced and assigned to an issuer profile.",
  };

  function buildHtml(p) {
    const demo = p.source === "demo";
    const mark = demo ? DEMO_CHIP : "";
    const hasScore = p.score != null;
    const c = hasScore ? color(p.score) : "var(--defi-text-dim)";
    const sourceBadge = demo ? DEMO_CHIP
      : `<span class="defi-chip" style="background:rgba(43,212,164,.12);color:#2bd4a4;border-color:rgba(43,212,164,.3)">Your wallet · ${esc(p.walletShort)}</span>`;

    const factsRow = (label, value, valueColor) => `
      <div style="display:flex;justify-content:space-between;gap:12px;padding:10px 0;border-bottom:1px solid rgba(148,163,184,.1)">
        <span style="font-size:13px;text-align:left;color:var(--defi-text-dim)">${esc(label)}</span>
        <strong style="font-size:13px;text-align:right;${valueColor ? "color:" + valueColor : ""}">${esc(value)}</strong>
      </div>`;
    const breakdownRow = (label, value, totalValue, accent) => {
      const pct = totalValue > 0 ? (value / totalValue) * 100 : 0;
      return `
        <div style="margin-bottom:10px">
          <div style="display:flex;justify-content:space-between;gap:12px;font-size:12px;color:var(--defi-text-dim);margin-bottom:4px">
            <span>${esc(label)}</span><span>${esc(fmtUsd(value))} · ${pct.toFixed(1)}%</span>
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

    const basisNote = p.rated && p.basisCount < p.numAssets
      ? `Computed on ${p.basisCount} of ${p.numAssets} holdings (priced and assigned to an issuer profile).` : "";
    const hhiText = p.hhi == null ? "Withheld" : p.hhi + " · " + (p.hhi < 1500 ? "Diversified" : p.hhi < 2500 ? "Moderate" : p.hhi < 5000 ? "Concentrated" : "Highly concentrated");
    const hhiColor = p.hhi == null ? null : p.hhi < 1500 ? "#2bd4a4" : p.hhi < 2500 ? "#5b8cff" : p.hhi < 5000 ? "#f5b042" : "#fc6464";
    // A sum over no priced token is not $0.
    const total = p.pricedCount ? fmtUsd(p.totalValue) : "Not available";
    const unpriced = `<span data-portfolio-unpriced style="white-space:nowrap">unpriced: ${p.unpricedCount}</span>`;

    const facts = `
            ${factsRow("Holdings", p.numAssets + (p.numAssets === 1 ? " RWA asset" : " RWA assets"))}
            ${factsRow("Priced", p.pricedCount + " · unpriced " + p.unpricedCount, p.unpricedCount ? "#f5b042" : null)}
            ${p.rated ? factsRow("Unassigned issuers", p.unassignedCount, p.unassignedCount ? "#f5b042" : null) +
              factsRow("Weighted risk score", p.weightedRisk == null ? "Withheld" : p.weightedRisk) +
              factsRow("Diversification bonus", p.diversificationBonus == null ? "Withheld" : (p.diversificationBonus >= 0 ? "+" : "") + p.diversificationBonus + " pts", p.diversificationBonus == null ? null : p.diversificationBonus >= 0 ? "#2bd4a4" : "#fc6464") : ""}
            ${factsRow("Concentration by issuer (HHI)" + (p.unpricedCount ? ", priced tokens only" : ""), hhiText, hhiColor)}`;

    const headline = hasScore ? `
          <div style="font-size:64px;font-weight:800;line-height:1;color:${c};margin-top:18px" data-portfolio-score>${p.score}</div>
          <div style="font-size:28px;font-weight:700;margin-top:4px">${p.grade}</div>
          <div style="display:inline-block;margin-top:14px;padding:6px 14px;border-radius:999px;font-size:13px;font-weight:600;background:${c}22;color:${c}">${p.tier}</div>
          ${p.status === "partial" ? `<div style="margin-top:8px;font-size:12px;color:#f5b042">Partial${basisNote ? " · " + esc(basisNote) : ""}</div>` : ""}
          <div style="margin-top:14px;display:flex;gap:6px;justify-content:center;flex-wrap:wrap">${sourceBadge}</div>
          <div style="margin-top:12px;${DIM}">Total RWA exposure (priced, USD): <strong style="color:var(--defi-text)" data-portfolio-total>${esc(total)}</strong>
            · ${unpriced}</div>` : `
          <div style="font-size:${p.pricedCount ? 40 : 24}px;font-weight:800;line-height:1.2;margin-top:10px;overflow-wrap:anywhere" data-portfolio-total>${esc(total)}</div>
          <div style="margin-top:4px;${DIM}">${p.pricedCount ? "Total of the priced tokens, in USD" : "No token here has a price, so there is no total"} · ${unpriced}</div>
          <div style="margin-top:12px;display:flex;gap:6px;justify-content:center;flex-wrap:wrap">${sourceBadge}</div>
${p.rated ? "" : `
          <div style="margin-top:16px;border-top:1px solid rgba(148,163,184,.1)">${facts}</div>`}
          <div style="margin-top:14px;text-align:left;${DIM}" data-portfolio-score-withheld><strong style="color:var(--defi-text)">Score withheld.</strong> ${esc(WITHHELD[p.reason] || "There is not enough evidence for one.")}</div>`;

    const main = `
        <div class="defi-card" style="min-width:0" data-part="exposure">
          ${demo ? cardTitle("Portfolio RWA Risk") : RWA.titleRow(hasScore ? "Portfolio RWA Risk" : TITLE, "portfolio-refresh-btn")}
          <div style="text-align:center">${headline}</div>
        </div>`;
    const map = `
        <div class="defi-card" style="min-width:0">
          ${cardTitle("📦 Diversification map", mark)}
          <div style="height:240px;margin-top:10px;position:relative"><canvas id="portfolio-diversification-chart"></canvas></div>
        </div>`;
    const stats = `
        <div class="defi-card" style="min-width:0">
          ${cardTitle("📊 Portfolio stats", mark)}
          <div style="margin-top:8px">${facts}
          </div>
          ${basisNote ? `<div style="font-size:12px;color:var(--defi-text-dim);margin-top:8px">${esc(basisNote)}</div>` : ""}
        </div>`;
    const classes = `
        <div class="defi-card" style="min-width:0">
          ${cardTitle("Asset-class breakdown", mark)}
          <div style="margin-top:14px">${classRows}</div>
        </div>`;
    const correlation = `
        <div class="defi-card" style="min-width:0">
          ${cardTitle("Cross-asset correlation to BTC", mark)}
          <div style="height:260px;margin-top:10px"><canvas id="portfolio-correlation-chart"></canvas></div>
        </div>`;
    const grid = (min, cards) => `
      <div class="defi-grid" style="grid-template-columns:repeat(auto-fit,minmax(min(100%,${min}px),1fr));margin-bottom:18px">${cards.join("")}
      </div>`;

    // Without one price there are no shares to draw, and the first card says so.
    const cards = p.rated ? grid(280, [main, map, stats]) + grid(320, [classes, correlation])
      : p.pricedCount ? grid(360, [main, map]) + grid(360, [classes]) : grid(360, [main]);
    return `
      ${cards}
      <div class="defi-card">
        ${cardTitle("Holdings detail", mark)}
        ${holdingsHtml(p)}
        <div style="margin-top:12px;font-size:12px;color:var(--defi-text-dim);line-height:1.5">${p.rated ? `
          Portfolio score = value-weighted average of ${p.source === "demo" ? "sample issuer scores" : "curated per-issuer composite scores"} over holdings that are both priced
          and assigned to an issuer profile, plus diversification bonuses for distinct issuers (+15 each, cap +60) and asset
          classes (+12 each, cap +30), minus a Herfindahl–Hirschman concentration penalty when HHI > 5000. Unpriced holdings
          are listed and excluded from totals, weights and HHI; holdings whose issuer has no profile are unassigned and not
          rated. The score is withheld when fewer than ${Math.round(MIN_COUNT_COVERAGE * 100)}% of holdings can be used.` : `
          Unpriced tokens are listed and left out of totals, shares and concentration. Concentration is the Herfindahl–Hirschman index over
          issuers: 10,000 means one issuer. It is withheld when fewer than ${Math.round(MIN_COUNT_COVERAGE * 100)}% of holdings are priced.`}
          Values are USD. Not investment advice. <a href="/methodology/" style="color:var(--defi-accent)">Methodology</a>
        </div>
      </div>`;
  }

  function holdingsHtml(p) {
    const wallet = p.source !== "demo";
    const td = "padding:10px;border-bottom:1px solid rgba(148,163,184,.08)";
    // Figures first: on a phone the rest of the row scrolls.
    const head = [["Asset"]].concat(wallet ? [["Amount", 1]] : [], [["Value (USD)", 1], ["Issuer"], ["Class"]], p.rated ? [["Score", 1], ["BTC corr.", 1]] : []);
    const row = (h) => {
      const pr = h.profile;
      const issuer = !p.rated ? esc(h.issuer || "Unknown") : h.issuerKey ? esc(h.issuerKey) : "Unassigned" + (h.issuer ? " (" + esc(h.issuer) + ")" : "");
      return `
                  <tr data-holding-status="${esc(h.rowStatus)}">
                    <th scope="row" style="${td};font-weight:600;text-align:left">${esc(h.asset)}</th>${wallet ? `
                    <td style="${td};text-align:right">${h.amount == null ? `<span style="color:var(--defi-text-dim)">Not available</span>` : esc(RWA.fmtAmount(h.amount))}</td>` : ""}
                    <td style="${td};text-align:right">${h.value == null ? "Unpriced" : esc(fmtUsd(h.value))}</td>
                    <td style="${td};color:var(--defi-text-dim)">${issuer}</td>
                    <td style="${td};color:var(--defi-text-dim)">${esc(h.category || (pr && pr.assetClass) || "—")}</td>${p.rated ? `
                    <td style="${td};text-align:right;color:${pr ? color(pr.compositeScore) : "var(--defi-text-dim)"};font-weight:700">${pr ? pr.compositeScore + " · " + gradeFor(pr.compositeScore) : "not scored"}</td>
                    <td style="${td};text-align:right">${pr ? pr.correlationToBTC.toFixed(2) : "—"}</td>` : ""}
                  </tr>`;
    };
    return `
        <div style="overflow-x:auto;margin-top:8px" tabindex="0" role="region" aria-label="Holdings detail">
          <table style="width:100%;border-collapse:collapse;font-size:13px">
            <thead>
              <tr style="color:var(--defi-text-dim);font-size:12px;text-transform:uppercase;letter-spacing:.06em">
                ${head.map(([text, right]) => `<th scope="col" style="padding:8px 10px;border-bottom:1px solid rgba(148,163,184,.15);text-align:${right ? "right" : "left"}">${text}</th>`).join("")}
              </tr>
            </thead>
            <tbody>${p.holdings.map(row).join("")}
            </tbody>
          </table>
        </div>`;
  }

  function renderDiversificationChart(portfolio) {
    const canvas = document.getElementById("portfolio-diversification-chart");
    if (!canvas || !window.DefiCharts) return;
    const holdings = portfolio.holdings.filter((h) => h.value != null);
    const totalValue = portfolio.totalValue;
    const labels = holdings.map((h) => h.asset);
    const values = holdings.map((h) => h.value);
    const sample = portfolio.source === "demo";
    const T = window.DefiCharts.theme();
    window.DefiCharts.draw(canvas, { entry: "composition", spec: {
      period: sample ? "none, no wallet was scanned" : "one wallet scan", source: sample ? "sample data" : "wallet scan",
      title: "Diversification map",
      summary: (sample ? "Sample data, not your wallet. " : "") +
        holdingCount(holdings.length, "priced") + "; " + holdingCount(portfolio.unpricedCount, "unpriced") + " excluded. " +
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
    }, config: {
      type: "doughnut",
      data: {
        labels,
        datasets: [{
          data: values,
          backgroundColor: holdings.map((_, i) => T.series[i % (T.series.length || 1)]),
          borderColor: T.separator,
          borderWidth: 2,
        }],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        cutout: "60%",
        plugins: {
          legend: { position: "bottom", labels: { color: T.text, boxWidth: 10, font: { size: 12 } } },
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
    }, canDraw: totalValue > 0 });
  }

  function holdingCount(n, kind) { return n + " " + (kind ? kind + " " : "") + (n === 1 ? "holding" : "holdings"); }

  function renderCorrelationChart(portfolio) {
    const canvas = document.getElementById("portfolio-correlation-chart");
    if (!canvas || !window.DefiCharts) return;
    const enriched = portfolio.holdings.filter((h) => h.profile);
    const labels = enriched.map((h) => h.asset);
    const values = enriched.map((h) => h.profile.correlationToBTC);
    const sample = portfolio.source === "demo";
    const T = window.DefiCharts.theme();
    window.DefiCharts.draw(canvas, { entry: "ranking", spec: {
      // The numbers of the sample were never measured, so it names no period and no research.
      period: sample ? "none, invented for the sample" : "90-day estimates", source: sample ? "sample figures" : "curated issuer profiles",
      title: "Cross-asset correlation to BTC",
      summary: (sample ? "Sample data, not your wallet. " : "") +
        holdingCount(enriched.length) + (sample ? " with sample issuer figures; " : " with a curated issuer profile; ") +
        holdingCount(portfolio.unassignedCount, "unassigned") + " excluded. " + (sample ? "The correlations are sample figures, not measurements."
          : "These are curated 90-day correlation estimates, not live measurements."),
      unit: "Correlation coefficient (unitless)",
      universe: sample ? "Sample figures, not measured · date unavailable" : "Curated issuer profiles · measurement date unavailable",
      columns: [
        { key: "asset", label: "Asset", rowHeader: true },
        { key: "correlation", label: "BTC correlation", numeric: true },
      ],
      rows: labels.map((asset, i) => ({ asset, correlation: values[i] })),
      empty: sample ? "No holdings with sample issuer figures." : "No holdings with a curated issuer profile.",
    }, config: {
      type: "bar",
      data: {
        labels,
        datasets: [{
          label: "BTC correlation",
          data: values,
          backgroundColor: T.series[0],
          borderRadius: 6,
        }],
      },
      options: {
        indexAxis: "y",
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { display: false } },
        scales: {
          x: { ticks: { color: T.dim }, grid: { color: T.grid }, suggestedMin: 0, max: 1 },
          y: { ticks: { color: T.text, font: { size: 11 } }, grid: { display: false } },
        },
      },
    }, canDraw: values.length > 0 });
  }

  // -------- public render ------------------------------------------------
  const box = () => document.getElementById("portfolio-rwa-exposure-container");
  const NO_WALLET = { "signed-out": "no_wallet_connected", "none-linked": "no_linked_wallet", "unreadable": "account_unreadable" };
  let said = null;   // what the page says about the wallet, for the announcement

  /** The typed result for this page state: the wallet's, or the sample for a visitor who is signed out. */
  function resultFor(page, scan) {
    if (page.status === "checking") return noHoldings(null, "pending", "session_pending");
    if (page.wallet) return compute({ wallet: page.wallet, scan });
    if (page.status === "signed-out" && !hadWallet) return compute({ wallet: null });
    return noHoldings(null, "unavailable", NO_WALLET[page.status]);
  }

  function render() {
    const container = box();
    if (!container) return Promise.resolve();
    const page = RWA.pageWallet();
    if (page.wallet) hadWallet = true;
    const scan = page.wallet ? readScan(page.wallet) : null;
    try {
      const portfolio = resultFor(page, scan);
      lastResult = portfolio;
      said = saidOf(page, scan, portfolio);
      container.innerHTML = portfolio.holdings.length
        ? (said ? `<div style="margin-bottom:18px" data-part="exposure-state">${RWA.blockHtml(said)}</div>` : "") + buildHtml(portfolio)
        : stateHtml(said);
      // A wallet that is still being read is not "unavailable" to a report.
      if (portfolio.status !== "pending") publish(page, toReportResult(portfolio));
      renderDiversificationChart(portfolio);
      renderCorrelationChart(portfolio);
    } catch (err) {
      console.warn("[portfolio-rwa-exposure] render failed:", err);
      lastResult = null;
      publish(page, { status: "unavailable", reason: "render_failed" });
      said = { state: "error", detail: "Your RWA exposure could not be drawn. The fault is ours. Nothing in your wallet or account was changed." };
      container.innerHTML = stateHtml(said);
    }
    if (container.setAttribute) container.setAttribute("aria-busy", String(!!said && said.state === "loading"));
    return Promise.resolve();
  }

  function publish(page, result) {
    if (!window.DefiRwaReport) return;
    try { window.DefiRwaReport.publishModule("portfolioAggregate", Object.assign({ wallet: page.wallet }, result)); } catch (_) {}
  }

  // The score module reads the wallet. Its market data can take longer and is not
  // needed here, so the page is drawn as soon as the wallet has answered.
  async function refresh() {
    const m = window.DefiRWAScore;
    if (m && typeof m.refresh === "function") {
      await new Promise((done) => {
        window.addEventListener("defi:rwa:wallet-scan", done, { once: true });
        m.refresh().then(done, done);
      });
    }
    return render();
  }

  function refreshedText() {
    const p = lastResult;
    if (!p || p.source === "demo") return "";
    const found = p.holdings.length ? `Tracked tokens found: ${p.numAssets}, unpriced: ${p.unpricedCount}. ` +
      (p.pricedCount ? `Total of the priced tokens: ${fmtUsd(p.totalValue)}. ` : "") : "";
    return (said && said.state === "unavailable" ? "" : "Page refreshed. ") + found + RWA.spoken(said);
  }

  function init() {
    const container = box();
    if (!container) return;
    const banner = window.DefiRwaProvenance;
    if (banner && typeof banner.setUsableRecords === "function") {
      banner.setUsableRecords("portfolio-rwa-exposure", Object.values(ISSUER_PROFILE).filter(isDated).length);
    }
    RWA.bindRefresh(container, refresh, refreshedText);
    window.addEventListener("defi:rwa:wallet-scan", render);
    const dw = window.DefiWallet;
    if (dw && typeof dw.onPageWallet === "function") { dw.onPageWallet(render); return; }
    render();
    if (dw && typeof dw.on === "function") dw.on("change", render);
  }

  window.DefiPortfolioRWA = {
    render, refresh, compute, toReportResult, profiles: ISSUER_PROFILE, result: () => lastResult,
  };

  // The session and wallet scripts of the page come after this one.
  if (document.readyState === "complete") {
    init();
  } else {
    if (box()) box().innerHTML = stateHtml({ state: "loading", title: TITLE, detail: "Checking whether you are signed in." });
    document.addEventListener("DOMContentLoaded", init);
  }
})();
