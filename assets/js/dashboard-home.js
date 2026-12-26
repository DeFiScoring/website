(function () {
  const count = (n, one, many) => n + " " + (n === 1 ? one : many || one + "s");

  // Currency-aware formatter (Intl.NumberFormat). The currency is always the
  // one the figures are in (the response `fiat`), never the local preference
  // (#73): the preference is what was asked for, not what came back. A payload
  // that names no currency is USD.
  function fmtFiat(n, currency) {
    const ccy = (currency || "USD").toUpperCase();
    try {
      return new Intl.NumberFormat(undefined, {
        style: "currency", currency: ccy, maximumFractionDigits: 2,
      }).format(n || 0);
    } catch (_e) {
      return ccy + " " + (Math.round((n || 0) * 100) / 100).toLocaleString();
    }
  }
  function escapeHtml(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  function fmtAmount(n) {
    if (!Number.isFinite(n) || n === 0) return "0";
    if (n >= 1000) return n.toLocaleString(undefined, { maximumFractionDigits: 2 });
    if (n >= 1)    return n.toLocaleString(undefined, { maximumFractionDigits: 4 });
    return n.toLocaleString(undefined, { maximumFractionDigits: 6 });
  }

  // Map worker chain IDs (slugs) to block-explorer URLs. Mirrors
  // worker/lib/chains.js; kept inline so the home dashboard can deep-link
  // to a token's tokentxns page without an extra round-trip.
  const EXPLORERS = {
    ethereum: "https://etherscan.io",
    optimism: "https://optimistic.etherscan.io",
    arbitrum: "https://arbiscan.io",
    base:     "https://basescan.org",
    polygon:  "https://polygonscan.com",
    bnb:      "https://bscscan.com",
    avalanche:"https://snowtrace.io",
    gnosis:   "https://gnosisscan.io",
    linea:    "https://lineascan.build",
    scroll:   "https://scrollscan.com",
    zksync:   "https://explorer.zksync.io",
  };

  // P2 — render the per-chain scan status table when the portfolio total
  // is $0, so users understand whether the scan ran and what it found
  // instead of staring at $0 with no context.
  // #73: the currency the worker actually priced in (it falls back to USD when
  // the requested rate is unavailable). Never the local preference alone.
  function ccyOf(portfolio) {
    return ((portfolio && portfolio.fiat) || "USD").toUpperCase();
  }

  function renderPortfolioStatus(portfolio) {
    const card = document.getElementById("defi-portfolio-status");
    const rowsEl = document.getElementById("defi-portfolio-status-rows");
    const sumEl = document.getElementById("defi-portfolio-status-summary");
    const hintEl = document.getElementById("defi-portfolio-status-hint");
    if (!card || !rowsEl) return;

    const chains = Array.isArray(portfolio.chains) ? portfolio.chains
                  : Array.isArray(portfolio.chainSummaries) ? portfolio.chainSummaries
                  : [];
    const total = Number(portfolio.total_value_usd || portfolio.portfolioFiat || 0);
    const tokensOn = (c) => Number(c.tokens ? c.tokens.length : c.token_count || 0);
    const unread = (c) => !!(c.error || (c.errors && c.errors.length));

    if (!chains.length) { card.style.display = "none"; return; }

    // Show the card whenever we hit $0 OR there's an error on any chain —
    // otherwise the holdings card alone tells the story.
    const hasError = chains.some(unread);
    if (total > 0 && !hasError) { card.style.display = "none"; return; }
    card.style.display = "";

    const held = chains.filter((c) => tokensOn(c) > 0);
    sumEl.textContent = "Tokens on " + held.length + " of " + count(chains.length, "chain");

    rowsEl.innerHTML = chains.map((c) => {
      const v = Number(c.totalFiat || c.total_value_usd || 0), tokens = tokensOn(c);
      // Why a chain was not read is for the console: it names providers and codes.
      if (unread(c)) console.warn("[dashboard] " + (c.chain || c.chainName) + " not read:", c.error || c.errors);
      const found = tokens ? (v > 0 ? fmtFiat(v, ccyOf(portfolio)) : "no price") + " · " + count(tokens, "token") : "";
      const [dot, label] = unread(c) ? ["var(--defi-bad)", found ? "Partly read · " + found : "Could not be read"]
        : tokens || v > 0 ? ["var(--defi-good)", found || fmtFiat(v, ccyOf(portfolio))] : ["var(--defi-text-muted)", "No balances"];
      return '<div style="display:flex;flex-wrap:wrap;align-items:center;gap:2px 8px;padding:6px 10px;background:rgba(255,255,255,0.03);border-radius:6px;font-size:12px">' +
        '<span style="width:8px;height:8px;border-radius:50%;background:' + dot + '"></span>' +
        '<span style="font-weight:600;flex:0 0 auto">' + escapeHtml(c.chainName || c.chain || "Unknown chain") + '</span>' +
        '<span style="color:var(--defi-text-dim)">' + escapeHtml(label) + '</span>' +
        '</div>';
    }).join("");

    const failed = chains.filter(unread).length;
    const recentOnly = chains.filter((c) => c.token_list === "recent_only").map((c) => c.chainName || c.chain);
    hintEl.textContent = [
      failed ? count(failed, "chain") + " could not be read in full, so balances can be missing. Press \u21bb on Portfolio value to try again." : "",
      !failed && !held.length ? "Each chain answered, and none has a balance for this wallet." : "",
      recentOnly.length ? "On " + recentOnly.join(", ") + " only tokens that moved recently could be listed." : "",
    ].filter(Boolean).join(" ");
  }

  // P3 — token-by-token holdings table.
  function renderHoldings(portfolio) {
    const card = document.getElementById("defi-holdings");
    const rowsEl = document.getElementById("defi-holdings-rows");
    const countEl = document.getElementById("defi-holdings-count");
    if (!card || !rowsEl) return;
    const positions = Array.isArray(portfolio.positions) ? portfolio.positions : [];
    if (!positions.length) { card.style.display = "none"; return; }
    card.style.display = "";
    countEl.textContent = positions.length + " token" + (positions.length === 1 ? "" : "s");

    // Group by chain (matches mobile-wallet UX). chain field can be the slug
    // (positions[].chainId in worker payload) or the display name — we
    // tolerate both since the legacy shape leaks the display name through.
    const groups = new Map();
    for (const p of positions) {
      const slug = (p.chainId || p.chain || "").toString().toLowerCase();
      if (!groups.has(slug)) groups.set(slug, { slug, name: p.chain || slug, items: [] });
      groups.get(slug).items.push(p);
    }
    // Sort groups by group fiat desc.
    const groupArr = Array.from(groups.values()).map((g) => ({
      ...g,
      fiat: g.items.reduce((s, p) => s + (p.value_usd || 0), 0),
    })).sort((a, b) => b.fiat - a.fiat);

    rowsEl.innerHTML = groupArr.map((g) => {
      const explorerBase = EXPLORERS[g.slug] || "";
      const items = g.items.slice().sort((a, b) => (b.value_usd || 0) - (a.value_usd || 0)).map((p) => {
        const sym = escapeHtml(p.symbol || p.name || "Token");
        const qty = fmtAmount(Number(p.amount || 0));
        const px = p.price_usd > 0 ? fmtFiat(p.price_usd, ccyOf(portfolio)) : "—";
        const val = p.value_usd > 0 ? fmtFiat(p.value_usd, ccyOf(portfolio)) : "—";
        const isNative = p.contract === "native" || /^Native\s/i.test(p.name || "");
        const explorerHref = explorerBase
          ? (isNative
              ? explorerBase + "/address/" + encodeURIComponent(window.DefiState.wallet || "")
              : explorerBase + "/token/" + encodeURIComponent(p.contract || "") + "?a=" + encodeURIComponent(window.DefiState.wallet || ""))
          : null;
        const symCell = explorerHref
          ? '<a href="' + escapeHtml(explorerHref) + '" target="_blank" rel="noopener" style="color:var(--defi-text);text-decoration:none">' + sym + ' ↗</a>'
          : sym;
        return '<div style="display:grid;grid-template-columns:minmax(0,1.4fr) 1fr 1fr 1fr;gap:10px;padding:8px 10px;background:rgba(255,255,255,0.02);border-radius:6px;font-size:13px;align-items:center">' +
          '<div style="font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + symCell + '</div>' +
          '<div style="color:var(--defi-text-dim);text-align:right;font-variant-numeric:tabular-nums">' + escapeHtml(qty) + '</div>' +
          '<div style="color:var(--defi-text-dim);text-align:right;font-variant-numeric:tabular-nums">' + escapeHtml(px) + '</div>' +
          '<div style="font-weight:600;text-align:right;font-variant-numeric:tabular-nums">' + escapeHtml(val) + '</div>' +
        '</div>';
      }).join("");

      return '<div style="margin-bottom:14px">' +
        '<div style="display:flex;justify-content:space-between;align-items:baseline;margin-bottom:6px;font-size:12px;color:var(--defi-text-dim);text-transform:uppercase;letter-spacing:0.5px">' +
          '<span>' + escapeHtml(g.name) + '</span>' +
          '<span>' + (g.fiat > 0 ? fmtFiat(g.fiat, ccyOf(portfolio)) : "—") + '</span>' +
        '</div>' +
        '<div style="display:grid;gap:4px">' + items + '</div>' +
      '</div>';
    }).join("");
  }

  function setNotice(id, text) {
    const el = document.getElementById(id);
    if (!el) return;
    if (!text) { el.style.display = "none"; el.textContent = ""; return; }
    el.style.display = "";
    el.textContent = text;
  }

  var C = window.DefiCredential;
  var B = window.DefiBands;

  // The hero: the same gauge, coverage meter and contribution bars the score
  // page draws, from assets/js/score-credential.js. renderMiniGauge and
  // renderBreakdown are gone — the first was a second copy of the arc, and the
  // second plotted f.weight, which is 35/25/15/10/15 for every wallet on the
  // platform and therefore told a reader nothing about their own score.
  // #523: the Excellent floor comes from the shared band table
  // (assets/js/score-bands.js, pinned to worker/lib/score.js BANDS by
  // test/facts.mjs), never a typed 720.
  function headline(value) {
    var top = B.BANDS[0];
    var gap = value - top.floor;
    return gap >= 0
      ? gap + " points clear of the " + top.label + " threshold."
      : (-gap) + " points from " + top.label + " (" + top.floor + ").";
  }

  function renderCredential(score) {
    var unscored = score.scored === false || score.score == null;
    var ended = score.reason === "session_ended";
    var denied = score.reason === "access_denied";
    var paused = score.reason === "score_paused"; // #820: a price feed has stopped
    var gauge = document.getElementById("score-mini-circle");
    if (gauge) gauge.innerHTML = C.gaugeHtml(unscored ? null : score.score);

    var pill = document.getElementById("stat-band");
    if (pill) {
      var meta = unscored ? B.UNKNOWN : B.forScore(score.score);
      pill.className = "defi-cred__band " + (unscored ? "" : B.className(score.score));
      pill.style.color = unscored ? B.UNKNOWN.color : "";
      pill.textContent = ended ? "Session ended" : paused ? "Paused" : denied ? "Access denied" : score.unavailable && window.DefiStatus
        ? window.DefiStatus.STATES.unavailable.icon + " " + window.DefiStatus.STATES.unavailable.label
        : meta.glyph + " " + meta.label +
        (unscored ? "" : " · " + B.rangeFor(meta.key)) +
        (!unscored && score.preliminary ? " · preliminary" : "");
    }

    var head = document.getElementById("score-headline");
    if (head) {
      head.textContent = ended ? "Session ended — sign in again to see your score."
        : denied ? "Score access denied." : paused ? "Current scores are paused — a price feed has stopped." : score.reason === "rate_limited" ? C.unscoredHeadline(score) : score.unavailable
        ? "Score unavailable — our sources did not answer. This is not a zero."
        : unscored
        ? C.unscoredHeadline(score)
        : headline(score.score);
    }

    var stamp = document.getElementById("score-mini-meta");
    if (stamp) {
      // With pillars to show, the line under the headline says why there is no score.
      stamp.textContent = unscored && score.factors.length ? "" : unscored
        ? (score.explanation || "Use this wallet on-chain, then re-scan to get a score.")
        : ["Computed " + new Date(score.updated_at).toLocaleTimeString(),
           score.model ? "model " + score.model : null].filter(Boolean).join(" · ");
    }

    C.drawIncomplete(score);

    var cov = document.getElementById("score-coverage");
    if (cov) cov.innerHTML = C.coverageHtml(score.factors, score.coverage, !unscored);

    var contribs = document.getElementById("score-contribs");
    if (contribs) contribs.innerHTML = C.contributionHtml(score.factors, score) + C.stepsHtml(score);
  }

  // Watched wallets against the plan's allowance. /api/quota already reports
  // it as {used, limit, remaining}; quota-widget.js fetches the same endpoint,
  // but this tile is the only place the number is stated as a fraction of what
  // the tier allows rather than as a bare count.
  async function renderWatchedQuota(generation) {
    var val = document.getElementById("stat-watched");
    var meta = document.getElementById("stat-watched-meta");
    if (!val) return;
    try {
      var base = (window.DEFI_RISK_WORKER_URL || "").replace(/\/$/, "");
      var res = await fetch(base + "/api/quota", { credentials: "include" });
      if (generation !== refreshGeneration) return;
      if (res.status === 401 || res.status === 403) { renderRefusal(res.status); return; }
      if (!res.ok) { statState("stat-watched", "unavailable"); return; }
      var j = await res.json();
      if (generation !== refreshGeneration) return;
      var q = j && j.quotas && j.quotas["watchlist.size"];
      if (!q || typeof q.used !== "number") { statState("stat-watched", "unavailable"); return; }
      val.removeAttribute("data-state");
      val.textContent = q.used;
      if (meta) {
        meta.textContent = typeof q.limit === "number"
          ? "of " + q.limit + (j.tier ? " on " + j.tier[0].toUpperCase() + j.tier.slice(1) : "")
          : "no limit on your plan";
      }
    } catch (e) { if (generation === refreshGeneration) statState("stat-watched", "unavailable"); }
  }

  // Text and table equivalent of the trend (#137), built from the same
  // history array the chart plots. It is written before Chart.js is touched,
  // so a blocked chart library still leaves the values readable.
  function pointTime(p) {
    const raw = p && (p.computed_at || p.date || p.captured_at);
    if (raw == null) return null;
    const d = new Date(raw);
    return isNaN(d.getTime()) ? null : d;
  }
  // Missing time intervals (#534). The trend's x axis is a list of snapshots,
  // not a time scale, so a stretch of days with no snapshot would be drawn as
  // one ordinary step and the line would bridge it. Where the spacing between
  // two snapshots is more than twice the usual spacing (and over two days),
  // a gap entry is inserted: it plots as a break in the line, appears in the
  // table as a row of its own, and the summary counts it.
  const DAY_MS = 86400000;
  function withGaps(history) {
    const h = Array.isArray(history) ? history.filter((p) => !(p && p.gap)) : [];
    if (h.length < 3) return h;
    const times = h.map(pointTime);
    if (times.some((t) => !t)) return h;
    const deltas = [];
    for (let i = 1; i < times.length; i++) deltas.push(times[i] - times[i - 1]);
    const sorted = deltas.slice().sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    const limit = Math.max(2 * median, 2 * DAY_MS);
    const out = [h[0]];
    for (let i = 1; i < h.length; i++) {
      const d = deltas[i - 1];
      if (d > limit) {
        out.push({ gap: true, score: null, model: null,
          from: times[i - 1].toISOString().slice(0, 10), to: times[i].toISOString().slice(0, 10),
          days: Math.round(d / DAY_MS), computed_at: times[i - 1].getTime() + d / 2 });
      }
      out.push(h[i]);
    }
    return out;
  }

  function trendTable(canvas, history, expanded) {
    if (!window.DefiChartTable) return;
    const all = (history || []).map((p) => {
      if (p && p.gap) return { gap: true, date: "No snapshot, " + p.from + " to " + p.to, score: null, model: "no snapshot for " + p.days + " days", days: p.days };
      const t = pointTime(p);
      return { date: t ? t.toISOString().slice(0, 10) : (p.month || null), score: typeof p.score === "number" ? p.score : null, model: p.model || null };
    });
    const rows = all.filter((r) => !r.gap);
    const gaps = all.filter((r) => r.gap);
    const vals = rows.map((r) => r.score).filter((v) => typeof v === "number");
    const real = (history || []).filter((p) => !(p && p.gap));
    const last = real.length ? pointTime(real[real.length - 1]) : null;
    let summary;
    if (!rows.length) summary = "No score snapshots yet for this wallet.";
    else if (!vals.length) summary = rows.length + " snapshots, none with a score value.";
    else {
      summary = rows.length + " snapshot" + (rows.length === 1 ? "" : "s") +
        (rows[0].date ? " from " + rows[0].date + " to " + rows[rows.length - 1].date : "") +
        ". Latest score " + (rows[rows.length - 1].score == null ? "unavailable" : rows[rows.length - 1].score) +
        "; lowest " + Math.min.apply(null, vals) + ", highest " + Math.max.apply(null, vals) + " on a 300–850 scale." +
        (rows.length - vals.length ? " " + count(rows.length - vals.length, "snapshot has", "snapshots have") + " no value." : "") +
        (gaps.length ? " " + count(gaps.length, "stretch", "stretches") + " with no snapshot, the longest " +
          count(Math.max.apply(null, gaps.map((g) => g.days)), "day") + ", shown as a break in the line." : "");
    }
    window.DefiChartTable.attach(canvas, {
      entry: "trend", title: "Score trend", unit: "score, 300–850", asOf: last,
      period: rows.length && rows[0].date ? rows[0].date + " to " + rows[rows.length - 1].date : "no snapshots yet", source: "DeFiScoring snapshots", summary: summary, expanded: expanded,
      empty: "No snapshots yet.",
      columns: [
        { key: "date", label: "Date (UTC)", rowHeader: true },
        { key: "score", label: "Score", numeric: true },
        { key: "model", label: "Model version", format: (v) => v },
      ],
      // Gap rows sit in date order, so the table lists what the chart plots.
      rows: all.map((r) => Object.assign({}, r, { model: r.model || "not recorded" })),
    });
  }

  // The trend note carries two meanings: "nothing yet" (plain .defi-empty)
  // and "could not draw" (the shared unavailable state, #138), so a failed
  // chart never looks like an empty history.
  function trendNote(note, state, text, rely) {
    if (!note) return;
    note.style.display = "";
    if (state && window.DefiStatus) {
      note.classList.remove("defi-empty");
      note.setAttribute("data-state", state);
      window.DefiStatus.render(note, state, { title: "Score trend", detail: text,
        rely: rely || "Your score history is unaffected; the table has the same values." });
    } else {
      note.classList.add("defi-empty");
      note.removeAttribute("data-state");
      note.textContent = text;
    }
  }

  function renderTrend(history, meta) {
    const canvas = document.getElementById("score-trend");
    const note = document.getElementById("score-trend-note");
    if (!canvas) return;
    // The days this plan sees, which is what the line covers.
    const title = document.getElementById("score-trend-title");
    if (title) title.textContent = "Score trend" + (meta && meta.days_applied > 0 ? " · last " + (meta.days_applied === 1 ? "day" : meta.days_applied + " days") : "");
    if (!history) {
      // Not read is not "no snapshots yet".
      const text = "Your score history could not be read just now. Press Refresh to try again.";
      if (window._trendChart) { window._trendChart.destroy(); window._trendChart = null; }
      canvas.style.display = "none";
      if (window.DefiChartTable) window.DefiChartTable.attach(canvas, { title: "Score trend", summary: text, empty: text, expanded: false,
        columns: [{ key: "date", label: "Date (UTC)" }, { key: "score", label: "Score" }], rows: [] });
      trendNote(note, "unavailable", text, "Your score above does not depend on it.");
      return;
    }
    history = withGaps(history);
    if (window._trendChart) { window._trendChart.destroy(); window._trendChart = null; }
    const hasChart = typeof Chart !== "undefined";
    trendTable(canvas, history, !hasChart && !!(history && history.length));
    // Chart.js is a CDN script. When it does not load, this used to fall
    // through to the "no snapshots yet" message below — telling the user their
    // history is empty when the truth is that we could not draw it. Same rule
    // as everywhere else here: we could not look is never there is nothing.
    if (typeof Chart === "undefined") {
      canvas.style.display = "none";
      trendNote(note, "unavailable", "The chart did not load. Reload the page to try again.");
      return;
    }
    if (!history || history.length === 0) {
      canvas.style.display = "none";
      trendNote(note, null, "No score history yet. Each complete score of this wallet adds a point here.");
      return;
    }
    canvas.style.display = "";
    if (note) {
      if (meta && meta.tier === "free" && meta.tier_cap_days && meta.tier_cap_days < 30) {
        note.style.display = "";
        note.classList.add("defi-empty");
        note.removeAttribute("data-state");
        note.innerHTML = 'Showing the last <strong>' + meta.days_applied + ' days</strong>. ' +
          '<a href="/pricing/" style="color:var(--defi-accent)">Upgrade to Pro</a> for full 30-day history.';
      } else {
        note.style.display = "none";
      }
    }
    // Build sensible date labels — the history endpoint returns `computed_at`
    // (ms epoch); legacy callers use `date` / `captured_at` / `month`.
    const labels = history.map((p) => {
      if (p.gap) return "no snapshot (" + p.days + " days)";
      const raw = p.computed_at || p.date || p.captured_at;
      if (raw) {
        try { return new Date(raw).toLocaleDateString(undefined, { month: "short", day: "numeric" }); } catch (e) {}
      }
      return p.month || "";
    });
    // Mark where the scoring model changed between two consecutive points.
    // Only flagged when BOTH sides carry a version: rows written before model
    // versioning have model === null, and "unknown -> 2026.08" is not evidence
    // the model actually changed there, only that we started recording it.
    // Drawing a marker for that would assert a discontinuity we can't confirm.
    const modelMarkers = [];
    // Gap entries carry no model: compare with the last real snapshot.
    let prev = null;
    for (let i = 0; i < history.length; i++) {
      if (!history[i] || history[i].gap) continue;
      const cur = history[i].model;
      if (i > 0 && prev && cur && prev !== cur) modelMarkers.push({ index: i, label: cur });
      prev = cur || null;
    }
    const modelChangePlugin = {
      id: "modelChange",
      afterDatasetsDraw: function (chart) {
        if (!modelMarkers.length) return;
        const area = chart.chartArea;
        const xScale = chart.scales.x;
        if (!area || !xScale) return;
        const c = chart.ctx;
        const marker = window.DefiCharts.theme().series[1];
        c.save();
        modelMarkers.forEach(function (m) {
          const x = xScale.getPixelForValue(m.index);
          if (!isFinite(x)) return;
          c.beginPath();
          c.setLineDash([4, 4]);
          c.lineWidth = 1;
          c.strokeStyle = marker;
          c.moveTo(x, area.top);
          c.lineTo(x, area.bottom);
          c.stroke();
          c.setLineDash([]);
          c.font = "600 10px Inter, system-ui, sans-serif";
          c.fillStyle = marker;
          c.textBaseline = "top";
          const label = "model " + m.label;
          const w = c.measureText(label).width;
          // Keep the label inside the plot area when the change is near the edge.
          c.fillText(label, Math.min(x + 4, area.right - w - 2), area.top + 4);
        });
        c.restore();
      },
    };

    try {
      const T = window.DefiCharts.theme();
      window._trendChart = window.DefiCharts.construct(canvas, "trend", {
        type: "line",
        plugins: [modelChangePlugin],
        data: {
          labels: labels,
          datasets: [{
            label: "Score", data: history.map((p) => p.score),
            borderColor: T.line, backgroundColor: T.areaBottom,
            fill: true, tension: 0.35, pointRadius: 3,
          }],
        },
        options: {
          responsive: true, maintainAspectRatio: false,
          plugins: {
            legend: { display: false },
            tooltip: {
              callbacks: {
                afterLabel: function (item) {
                  const m = history[item.dataIndex] && history[item.dataIndex].model;
                  return m ? "Model " + m : "";
                },
              },
            },
          },
          scales: {
            x: { ticks: { color: T.dim }, grid: { color: T.grid } },
            y: { suggestedMin: 300, suggestedMax: 850, ticks: { color: T.dim }, grid: { color: T.grid } },
          },
        },
      });
    } catch (e) {
      // Chart.js loaded but could not draw (bad context, plugin error): never
      // leave a blank canvas; the table has the same values.
      console.warn("[dashboard] score trend chart failed:", e);
      window._trendChart = null;
      if (window.DefiChartTable && window.DefiChartTable.fallback) window.DefiChartTable.fallback(canvas);
      trendNote(note, "unavailable", "The chart could not be drawn. The table below has the same values.");
    }
  }

  // Stat cards (#138): a card shows a figure, or a state in words. It never
  // keeps the placeholder dash once loading ends, and a source that did not
  // answer never reads as 0 or $0.
  function statState(id, state, text) {
    const el = document.getElementById(id);
    if (!el) return;
    el.setAttribute("data-state", state);
    el.innerHTML = window.DefiStatus
      ? window.DefiStatus.badge(state, text ? { text: text } : undefined)
      : (text || (state === "loading" ? "Loading" : "Unavailable"));
  }
  function statFigure(id, value, badge) {
    const el = document.getElementById(id);
    if (!el) return;
    el.removeAttribute("data-state");
    el.textContent = value;
    if (badge && window.DefiStatus) {
      el.insertAdjacentHTML("beforeend", " " + window.DefiStatus.badge(badge.state, badge.text ? { text: badge.text } : undefined));
      el.setAttribute("data-state", badge.state);
    }
  }
  const STAT_IDS = ["stat-value", "stat-positions", "stat-alerts", "stat-watched"];

  // Portfolio scan state. A payload with no chain list (an older worker)
  // carries no evidence of failure, so it reads as observed unless flagged.
  function portfolioState(portfolio) {
    const p = portfolio || {};
    if (p.reduced) return { state: "partial", missing: "Not read in full" };
    const hasChains = Array.isArray(p.chains) || Array.isArray(p.chainSummaries);
    if (hasChains && window.DefiStatus) return window.DefiStatus.fromScan(p);
    if (p.partial) return { state: "partial", missing: "Some chains did not answer" };
    return { state: null };
  }

  // The value and the number of tokens. A figure is only shown when something
  // was read: a value that nobody could work out is never $0.
  function renderBalances(portfolio) {
    const text = (id, t) => { const el = document.getElementById(id); if (el) el.textContent = t; };
    const scan = portfolioState(portfolio);
    const raw = portfolio.portfolioFiat != null ? portfolio.portfolioFiat : portfolio.total_value_usd;
    const positions = Array.isArray(portfolio.positions) ? portfolio.positions : [];
    const tokens = Math.max(positions.length, Number(portfolio.totalTokens) || 0);
    if (scan.state === "unavailable" || (raw == null && !tokens)) {
      statState("stat-value", "unavailable");
      statState("stat-positions", "unavailable");
      text("stat-value-meta", scan.missing || "The value could not be read");
      text("stat-positions-meta", "Your tokens could not be read");
      return;
    }
    const partial = scan.state === "partial", total = Number(raw);
    const fiat = (portfolio.fiat || "USD").toUpperCase();
    const chains = [].concat(portfolio.chains || portfolio.chainSummaries || []).filter((c) => (c.tokens ? c.tokens.length : c.token_count) > 0).length ||
      new Set(positions.map((p) => p.chainId || p.chain)).size;
    const unpriced = portfolio.unpricedCount != null ? Number(portfolio.unpricedCount) : positions.filter((p) => !(p.value_usd > 0)).length;
    // #73: shown in USD when the requested currency's rate is unavailable.
    const inUsd = portfolio.requested_fiat && portfolio.requested_fiat !== fiat ? " · in " + fiat + " (" + portfolio.requested_fiat + " rate unavailable)" : "";
    if (total > 0 || (!tokens && !partial)) {
      statFigure("stat-value", fmtFiat(total, fiat), scan.state ? { state: scan.state, text: partial ? scan.missing : null } : null);
      text("stat-value-meta", (tokens ? "across " + count(chains, "chain") : "on every chain we read") +
        (unpriced ? " · " + count(unpriced, "token") + " without a price not counted" : "") + inUsd);
    } else if (tokens) {
      statState("stat-value", "unpriced", "No price");
      text("stat-value-meta", "We found " + count(tokens, "token") + " but no price, so there is no value to show");
    } else {
      statState("stat-value", "partial", scan.missing);
      text("stat-value-meta", "Nothing was found where we could read, so the value is not known");
    }
    if (!tokens && partial) statState("stat-positions", "partial");
    else statFigure("stat-positions", String(tokens), partial ? { state: "partial" } : null);
    text("stat-positions-meta", !tokens ? (partial ? "Some of your tokens could not be read" : "no tokens found") : chains > 1 ? "counted on each chain" : "on " + count(chains, "chain"));
  }

  function renderAlertCount(alerts) {
    const el = document.getElementById("stat-alerts"), meta = document.getElementById("stat-alerts-meta");
    if (!alerts || alerts.unavailable) {
      statState("stat-alerts", "unavailable");
      meta.textContent = "Your alerts could not be read";
    } else if (alerts.plan === "free") {
      el.setAttribute("data-state", "tier-limited");
      el.innerHTML = '<a href="/dashboard/alerts/">Alerts are part of Pro</a>';
      meta.textContent = "Your plan is Free";
    } else {
      statFigure("stat-alerts", alerts.fired + (alerts.more ? "+" : ""));
      meta.textContent = "in the last 7 days";
    }
  }

  // Invalidate in-flight score, portfolio, quota and history responses after
  // a refusal, including when another request triggered the shared auth event.
  let refreshGeneration = 0;
  // The two blocks before any answer, and the wallet they are about now.
  const BLOCKS = ["defi-home-score", "defi-home-grid"];
  const untouched = BLOCKS.map((id) => document.getElementById(id).innerHTML);
  let drawnWallet = null;
  function sessionExpired() {
    return window.DefiAuth && window.DefiAuth.isSessionExpired && window.DefiAuth.isSessionExpired();
  }
  function renderRefusal(status) {
    refreshGeneration++;
    const ended = status === 401;
    const label = ended ? "Session ended" : "Access denied";
    const detail = ended ? "Sign in again to see your data. Nothing was deleted." : "You do not have access to this data.";
    const state = ended ? "signed-out" : "unavailable";
    renderCredential({ scored: false, score: null, unavailable: true, reason: ended ? "session_ended" : "access_denied",
      explanation: detail, factors: [], history: [] });
    STAT_IDS.forEach((id) => statState(id, state, label));
    renderHoldings({});
    renderPortfolioStatus({});
    ["stat-value-meta", "stat-positions-meta", "stat-alerts-meta", "stat-watched-meta", "defi-holdings-rows", "defi-holdings-count",
      "defi-portfolio-status-rows", "defi-portfolio-status-summary", "defi-portfolio-status-hint"].forEach((id) => {
      const el = document.getElementById(id); if (el) el.textContent = "";
    });
    if (window._trendChart) { window._trendChart.destroy(); window._trendChart = null; }
    const canvas = document.getElementById("score-trend");
    if (canvas) {
      canvas.style.display = "none";
      if (window.DefiChartTable) window.DefiChartTable.attach(canvas, {
        title: "Score trend", summary: detail, empty: detail, expanded: false,
        columns: [{ key: "date", label: "Date (UTC)" }, { key: "score", label: "Score" }], rows: [],
      });
    }
    const note = document.getElementById("score-trend-note");
    if (note) {
      note.style.display = "";
      note.setAttribute("data-state", state);
      if (window.DefiStatus) window.DefiStatus.render(note, state, { title: "Score trend", detail });
      else note.textContent = detail;
    }
    setNotice("home-status", label + " — " + detail);
    const stats = document.getElementById("home-stats");
    if (stats) stats.removeAttribute("aria-busy");
  }

  async function refresh(ev) {
    const generation = ++refreshGeneration;
    const wallet = window.DefiState.wallet;
    const empty = document.getElementById("defi-home-empty");
    const loaded = BLOCKS.map((id) => document.getElementById(id));
    loaded.forEach((el) => { el.style.display = wallet ? "" : "none"; });
    if (!wallet) { empty.style.display = ""; return; }
    empty.style.display = "none";
    // Another wallet: nothing of the last one stays under the new address.
    if (drawnWallet && drawnWallet !== wallet) {
      if (window._trendChart) { window._trendChart.destroy(); window._trendChart = null; }
      loaded.forEach((el, i) => { el.innerHTML = untouched[i]; });
      bindButtons();
    }
    drawnWallet = wallet;
    if (sessionExpired()) { renderRefusal(401); return; }

    setNotice("home-status", "Loading on-chain data…");
    const stats = document.getElementById("home-stats");
    if (stats) stats.setAttribute("aria-busy", "true");
    STAT_IDS.forEach((id) => statState(id, "loading"));
    // The score does not wait for the balances, which can take much longer. A
    // refusal is about the whole page and is handled below.
    const scoring = window.DefiAPI.getScore(wallet, !!ev && ev.type === "defi:scan").then((score) => {
      if (generation === refreshGeneration && !sessionExpired() && score.reason !== "session_ended" && score.reason !== "access_denied") renderCredential(score);
      return score;
    });
    try {
      const [score, portfolio, alerts] = await Promise.all([
        scoring,
        window.DefiAPI.getPortfolio(wallet),
        window.DefiAPI.getAlerts(wallet),
      ]);

      if (generation !== refreshGeneration) return;
      if (sessionExpired() || score.reason === "session_ended" || alerts.reason === "session_ended") { renderRefusal(401); return; }
      if (score.reason === "access_denied" || alerts.reason === "access_denied") { renderRefusal(403); return; }
      renderWatchedQuota(generation);

      renderBalances(portfolio);
      renderAlertCount(alerts);

      // P2/P3 — per-chain scan status + holdings table.
      renderPortfolioStatus(portfolio);
      renderHoldings(portfolio);


      // Tier-aware history: ask the worker for the longest window the user's
      // tier allows. Worker clamps to its own cap so we can safely request 365.
      // The fetch and the render are separated deliberately. Wrapping both
      // meant a throw inside renderTrend — a missing Chart.js, say — landed in
      // this catch and re-rendered with score.history, which mapWalletScore
      // hard-codes to [], producing "no snapshots yet" for a wallet with years
      // of them. A failed fetch says that the history could not be read.
      let hist = null, histMeta = null;
      try {
        const base = (window.DEFI_RISK_WORKER_URL || "").replace(/\/$/, "");
        const histResp = await fetch(base + "/api/health-score/" + encodeURIComponent(wallet) + "/history?days=365",
          { credentials: "include" });
        if (generation !== refreshGeneration) return;
        if (histResp.status === 401 || histResp.status === 403) { renderRefusal(histResp.status); return; }
        if (histResp.ok) {
          const j = await histResp.json();
          if (j && j.success) {
            hist = j.history || [];
            histMeta = { tier: j.tier, days_applied: j.days_applied, tier_cap_days: j.tier_cap_days };
          }
        }
      } catch (e) { console.warn("[dashboard] score history not read:", e); }
      if (generation !== refreshGeneration) return;
      if (sessionExpired()) { renderRefusal(401); return; }
      renderTrend(hist, histMeta);

      // The line under the points has the adjustments, and My Score the reasons.
      const notices = C.notesOf(score, score.scored !== false).concat(portfolio.notice).filter(Boolean);
      setNotice("home-status", notices.join("  •  "));
    } catch (e) {
      if (generation !== refreshGeneration) return;
      if (sessionExpired() || e.status === 401) { renderRefusal(401); return; }
      if (e.status === 403) { renderRefusal(403); return; }
      console.error(e);
      setNotice("home-status", "Some of this page could not be loaded. Press Refresh to try again.");
      // Whatever did not get a figure says so; no card is left on its dash. The
      // score may still be on its way, so its card only gives up when it has.
      scoring.catch(() => {
        if (generation !== refreshGeneration || document.getElementById("score-mini-circle").innerHTML) return;
        renderCredential({ scored: false, score: null, unavailable: true, factors: [], history: [],
          explanation: "The score could not be loaded. Press Refresh to try again." });
      });
      STAT_IDS.forEach((id) => {
        const el = document.getElementById(id);
        if (el && el.getAttribute("data-state") === "loading") statState(id, "unavailable");
      });
    } finally {
      if (stats && generation === refreshGeneration) stats.removeAttribute("aria-busy");
    }
  }

  window.addEventListener("defi:session-expired", () => {
    if (window.DefiState.wallet) renderRefusal(401);
  });
  function bindButtons() {
    const btn = document.getElementById("score-refresh-btn");
    if (btn) btn.addEventListener("click", () => {
      if (!window.DefiState.wallet) return;
      document.dispatchEvent(new CustomEvent("defi:scan", { detail: { wallet: window.DefiState.wallet } }));
    });
    // P2 — explicit "rescan portfolio" button bypassing the 30s edge cache.
    const pBtn = document.getElementById("portfolio-refresh-btn");
    if (pBtn) pBtn.addEventListener("click", () => {
      if (!window.DefiState.wallet) return;
      pBtn.disabled = true; const orig = pBtn.textContent; pBtn.textContent = "…";
      refresh().finally(() => { pBtn.disabled = false; pBtn.textContent = orig; });
    });
  }
  // Few visits open the breakdown of a pillar (assets/js/score-breakdown.js), so it
  // arrives with the first press on one. From then on it answers the presses itself.
  let breakdown = null;
  function firstPress(ev) {
    const row = ev.target.closest && ev.target.closest("#score-contribs [data-factor-name]");
    if (!row || window.DefiScoreBreakdown) return;
    if (ev.type === "keydown") {
      if (ev.key !== "Enter" && ev.key !== " ") return;
      ev.preventDefault();
      if (ev.repeat) return;
    }
    if (breakdown) return;
    const { breakdownJs, breakdownCss } = document.getElementById("score-contribs").dataset;
    const add = (tag, props) => new Promise((done, fail) => {
      document.head.appendChild(Object.assign(document.createElement(tag), props, { onload: done, onerror: fail }));
    });
    breakdown = Promise.all([add("link", { rel: "stylesheet", href: breakdownCss }), add("script", { src: breakdownJs })]).then(() => {
      // The rows may have been drawn anew meanwhile.
      const rows = [...document.querySelectorAll("#score-contribs [data-factor-name]")];
      const now = rows.find((r) => r.dataset.factorName === row.dataset.factorName);
      if (now) { now.focus({ preventScroll: true }); now.click(); }
    }).catch((e) => {
      breakdown = null;
      console.warn("[dashboard] breakdown not loaded:", e);
      window.DefiToast("The explanation of this part could not be loaded. Check your connection and try again.", "bad");
    });
  }
  document.addEventListener("click", firstPress);
  document.addEventListener("keydown", firstPress);

  document.addEventListener("DOMContentLoaded", () => { bindButtons(); refresh(); });
  document.addEventListener("defi:wallet-changed", refresh);
  document.addEventListener("defi:scan", refresh);
  // wallet-picker.js dispatches this when the user switches the active wallet
  // from the dropdown without changing the connected EIP-1193 account.
  window.addEventListener("defi:wallet-picked", refresh);
  // P5 — re-fetch the portfolio so prices/totals come back in the new
  // currency. Values are formatted in the currency the response reports (#73).
  document.addEventListener("defi:fiat-changed", refresh);
})();
