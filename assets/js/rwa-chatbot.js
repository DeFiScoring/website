/* DeFi Scoring – rwa-chatbot.js
 *
 * What the AI RWA Advisor adds to the shared conversation (risk-chatbot.js):
 *   • a first question about tokenized assets
 *   • context for the model from the typed report snapshot
 *     (assets/js/rwa-report-snapshot.js): module scores, their status, and the
 *     names and issuers of RWA tokens in a connected wallet. No address and no
 *     amounts; _includes/dashboard/advisor-chat.html says so before the start,
 *     so a new line here needs a word there.
 *   • the composite score beside the model's report
 *   • a PDF (jsPDF + autotable) with the model's text and the module results in
 *     sections of their own
 */
(function () {
  if (!window.DefiAdvisorChat || !document.querySelector('[data-advisor="rwa"]')) return;

  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c])); }
  function fmtUsd(v) {
    if (!v && v !== 0) return "—";
    if (v >= 1e9) return "$" + (v / 1e9).toFixed(2) + "B";
    if (v >= 1e6) return "$" + (v / 1e6).toFixed(2) + "M";
    if (v >= 1e3) return "$" + (v / 1e3).toFixed(0) + "k";
    return "$" + Math.round(v);
  }
  function gradeFor(score) { return globalThis.DefiRwaGrades.gradeOf(score); }
  function tierFor(score) { return globalThis.DefiRwaGrades.tierOf(score); }

  // -------- Context from the report snapshot (#120) ---------------------
  // Same typed snapshot the audit export uses (assets/js/rwa-report-snapshot.js):
  // module scores only where the module reported an observed value, holdings
  // only from a connected wallet (never the sample), unpriced kept unpriced.
  function gatherPortfolioContext() {
    const snap = window.DefiRwaReport ? window.DefiRwaReport.snapshot() : null;
    const wallet = snap && snap.subject.kind === "wallet" ? snap.subject.wallet : null;
    const issuer = (window.DefiRWAScore && window.DefiRWAScore.activeIssuer) || "n/a";
    const moduleScores = {};
    const moduleStatus = {};
    if (snap) {
      Object.keys(snap.modules).forEach((k) => {
        const m = snap.modules[k];
        moduleScores[k] = m.status === "observed" ? m.value : null;
        moduleStatus[k] = m.status;
      });
    }
    const walletAssets = wallet ? snap.holdings.rows.map((r) => ({
      symbol: r.asset, issuer: r.issuer || "—", value: r.value_usd, status: r.status,
    })) : [];
    const composite = snap && snap.composite.value != null ? snap.composite.value : null;
    const totalValue = wallet ? snap.holdings.total_usd : null;
    return { wallet, issuer, walletAssets, moduleScores, moduleStatus, composite, totalValue, snapshot: snap };
  }
  function buildContextMessage(ctx) {
    const lines = [];
    lines.push("PORTFOLIO CONTEXT (auto-injected):");
    lines.push("- Primary issuer: " + ctx.issuer);
    lines.push("- Wallet connected: " + (ctx.wallet ? "yes" : "no"));
    if (ctx.walletAssets.length) {
      lines.push("- Detected RWA holdings: " + ctx.walletAssets.map((a) => (a.symbol || a.name) + " (" + a.issuer + ")").join(", "));
    }
    lines.push("- Module scores so far (only modules that reported an observed score):");
    Object.entries(ctx.moduleScores).forEach(([k, v]) => {
      if (v != null) lines.push("    • " + k + ": " + v + " (" + gradeFor(v) + ")");
      else lines.push("    • " + k + ": no score (" + (ctx.moduleStatus[k] || "unavailable") + ")");
    });
    if (ctx.walletAssets.some((a) => a.value == null)) {
      lines.push("- Some holdings are unpriced and are excluded from totals.");
    }
    if (ctx.composite) lines.push("- Composite score: " + ctx.composite + " (" + gradeFor(ctx.composite) + " · " + tierFor(ctx.composite) + ")");
    lines.push("");
    lines.push("Use this context to ask sharper, more targeted questions about my holdings, time horizon, and risk tolerance.");
    return lines.join("\n");
  }

  // -------- Report ---------------------------------------------------------
  // Beside the model's words, never in them: the composite is this site's own.
  function reportFacts(report) {
    const ctx = gatherPortfolioContext();
    const chips = [
      ctx.composite ? `<span class="defi-chip">DeFi Scoring composite ${ctx.composite} · ${gradeFor(ctx.composite)}</span>` : "",
      report.overallPortfolioScore ? `<span class="defi-chip">AI score ${esc(String(report.overallPortfolioScore))}</span>` : "",
    ].join("");
    return chips ? `<p class="chat-report__facts">${chips}</p>` : "";
  }

  // -------- Personalised PDF (combines AI report + Modules 1–8) ----------
  function makePdf(JsPdf, r) {
    const ctx = gatherPortfolioContext();
    const doc = new JsPdf({ unit: "pt", format: "a4" });
    const PAGE_W = doc.internal.pageSize.getWidth();
    const PAGE_H = doc.internal.pageSize.getHeight();
    const M = 48;

    // Cover banner
    doc.setFillColor(20, 18, 50);
    doc.rect(0, 0, PAGE_W, 130, "F");
    doc.setFillColor(138, 92, 255);
    doc.rect(0, 130, PAGE_W, 4, "F");
    doc.setTextColor(255, 255, 255);
    doc.setFontSize(11);
    doc.setFont("helvetica", "normal");
    doc.text("DeFi Scoring · AI RWA Risk Advisor", M, 50);
    doc.setFontSize(22);
    doc.setFont("helvetica", "bold");
    doc.text(r.pdfTitle || "Your Personalised RWA Risk Report", M, 82);
    doc.setFontSize(11);
    doc.setFont("helvetica", "normal");
    doc.setTextColor(200, 215, 255);
    doc.text("Risk profile: " + (r.riskProfile || "—") + "  ·  Generated " + new Date().toLocaleDateString(),
             M, 108);

    let y = 168;

    // Composite callout
    doc.setFillColor(245, 247, 252);
    doc.roundedRect(M, y, PAGE_W - M * 2, 80, 6, 6, "F");
    doc.setTextColor(100, 116, 139);
    doc.setFontSize(10);
    doc.text("COMPOSITE PORTFOLIO SCORE (AS SHOWN ON THE PAGE)", M + 16, y + 22);
    doc.setFontSize(28);
    doc.setFont("helvetica", "bold");
    doc.setTextColor(40, 40, 40);
    doc.text(String(ctx.composite || "—") + "  " + (ctx.composite ? gradeFor(ctx.composite) : ""), M + 16, y + 56);
    doc.setFont("helvetica", "normal");
    doc.setFontSize(11);
    doc.setTextColor(100, 116, 139);
    if (ctx.composite) doc.text(tierFor(ctx.composite), PAGE_W - M - 16, y + 56, { align: "right" });
    if (r.overallPortfolioScore) doc.text("AI score: " + r.overallPortfolioScore, PAGE_W - M - 16, y + 22, { align: "right" });
    y += 110;

    // AI Summary
    doc.setFontSize(13);
    doc.setFont("helvetica", "bold");
    doc.setTextColor(40, 40, 40);
    doc.text("AI Risk Advisor Summary", M, y);
    y += 8;
    doc.setFont("helvetica", "normal");
    doc.setFontSize(11);
    doc.setTextColor(60, 60, 60);
    const summary = doc.splitTextToSize(r.summary || "(no summary returned)", PAGE_W - M * 2);
    doc.text(summary, M, y + 16);
    y += 16 + summary.length * 13 + 16;

    // Recommendations
    if (Array.isArray(r.recommendations) && r.recommendations.length) {
      if (y > PAGE_H - 180) { doc.addPage(); y = 60; }
      doc.setFontSize(13);
      doc.setFont("helvetica", "bold");
      doc.text("Personalised Recommendations", M, y);
      y += 8;
      const recRows = r.recommendations.map((rec) => [String(rec.project || ""), String(rec.reason || "")]);
      if (typeof doc.autoTable === "function") {
        doc.autoTable({
          startY: y + 4,
          head: [["Project / Asset", "Why it fits"]],
          body: recRows,
          theme: "striped",
          headStyles: { fillColor: [138, 92, 255], textColor: 255, fontSize: 10 },
          bodyStyles: { fontSize: 10 },
          margin: { left: M, right: M },
          columnStyles: { 0: { cellWidth: 140 } },
        });
        y = doc.lastAutoTable.finalY + 24;
      }
    }

    // Module scores table
    if (y > PAGE_H - 180) { doc.addPage(); y = 60; }
    doc.setFontSize(13);
    doc.setFont("helvetica", "bold");
    doc.setTextColor(40, 40, 40);
    doc.text("Module Scores (curated records, with their own dates)", M, y);
    const moduleLabels = {
      assetRisk:           "Module 1 · Asset & Protocol Risk",
      issuerDueDiligence:  "Module 2 · Issuer & Protocol Due Diligence",
      legalCompliance:     "Module 3 · Legal & Regulatory Compliance",
      custodyPor:          "Module 4 · Custody & Proof-of-Reserves",
      oracleIntegrity:     "Module 5 · Oracle & Data Integrity",
      liquidityRedemption: "Module 6 · Liquidity & Redemption Risk",
      yieldRiskAdjusted:   "Module 7 · Yield & Risk-Adjusted Performance",
      portfolioAggregate:  "Module 8 · Portfolio Exposure Aggregator",
    };
    const moduleRows = Object.entries(moduleLabels).map(([k, label]) => {
      const sc = ctx.moduleScores[k];
      return [label, sc != null ? String(sc) : "—",
              sc != null ? gradeFor(sc) : "—",
              sc != null ? tierFor(sc)  : "—"];
    });
    if (typeof doc.autoTable === "function") {
      doc.autoTable({
        startY: y + 8,
        head: [["Module", "Score", "Grade", "Tier"]],
        body: moduleRows,
        theme: "grid",
        headStyles: { fillColor: [30, 41, 59], textColor: 255, fontSize: 10 },
        bodyStyles: { fontSize: 10 },
        margin: { left: M, right: M },
      });
      y = doc.lastAutoTable.finalY + 24;
    }

    // Holdings (if any)
    if (ctx.walletAssets.length) {
      if (y > PAGE_H - 160) { doc.addPage(); y = 60; }
      doc.setFontSize(13);
      doc.setFont("helvetica", "bold");
      doc.text("Detected RWA Holdings", M, y);
      const holdRows = ctx.walletAssets.map((a) => [
        a.symbol || a.name || "RWA",
        a.issuer || "—",
        a.value == null ? "unpriced" : fmtUsd(a.value),
      ]);
      if (typeof doc.autoTable === "function") {
        doc.autoTable({
          startY: y + 8,
          head: [["Asset", "Issuer", "Value"]],
          body: holdRows,
          theme: "striped",
          headStyles: { fillColor: [91, 140, 255], textColor: 255, fontSize: 10 },
          bodyStyles: { fontSize: 10 },
          margin: { left: M, right: M },
        });
        y = doc.lastAutoTable.finalY + 24;
      }
    }

    // Methodology footer
    if (y > PAGE_H - 140) { doc.addPage(); y = 60; }
    doc.setFontSize(11);
    doc.setFont("helvetica", "bold");
    doc.text("Methodology & Disclaimer", M, y);
    doc.setFont("helvetica", "normal");
    doc.setFontSize(9);
    doc.setTextColor(80, 80, 80);
    const methodology = doc.splitTextToSize(
      "This personalised report combines a generative AI risk-advisor conversation with the deterministic module " +
      "scores rendered on the DeFi Scoring dashboard at the time of generation. Composite score is the unweighted mean " +
      "of the modules that reported an observed score; modules without one are excluded and shown as not scored. " +
      "Tiers: 750+ Low Risk · 650+ Moderate Risk · 550+ Elevated Risk · <550 High Risk. " +
      "AI recommendations are written by a language model from this conversation and the module statuses above. " +
      "They are not DeFi Scoring ratings, and no issuer is rated without a dated research record. " +
      "This report is for informational purposes only and is not investment, legal, or tax advice. " +
      "Full methodology at /methodology/.",
      PAGE_W - M * 2
    );
    doc.text(methodology, M, y + 16);

    // Page numbers
    const pageCount = doc.internal.getNumberOfPages();
    for (let i = 1; i <= pageCount; i++) {
      doc.setPage(i);
      doc.setFontSize(8);
      doc.setTextColor(140, 140, 140);
      doc.text("DeFi Scoring · " + new Date().toLocaleDateString() + " · Page " + i + " / " + pageCount,
               PAGE_W / 2, PAGE_H - 20, { align: "center" });
    }

    doc.save("RWA-Personalised-Report-" + new Date().toISOString().slice(0, 10) + ".pdf");
  }

  window.DefiAdvisorChat.mount({
    sessionPrefix: "rwa-",
    question: "First question: what do you want tokenized assets to do in your portfolio?",
    context: () => buildContextMessage(gatherPortfolioContext()),
    reportFacts,
    makePdf,
    pdfTables: true,
  });
})();
