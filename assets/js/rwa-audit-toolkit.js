/* DeFi Scoring – rwa-audit-toolkit.js
 *
 * Module 9 — RWA Research Export.
 *
 * Renders one typed report snapshot (assets/js/rwa-report-snapshot.js, #120)
 * as an on-page summary, a PDF, a CSV and a JSON file. Modules publish their
 * results to window.DefiRwaReport; nothing here reads module markup, and
 * nothing invents a holding or a score. A module that has not reported is
 * `unavailable`; with no wallet connected the report is a watermarked sample.
 *
 * Public API:
 *   window.DefiAuditToolkit.render()         -> Promise<void>
 *   window.DefiAuditToolkit.generate(format) -> Promise<object>  format: "pdf" | "csv" | "json" | "all"
 *                                                 (resolves to the snapshot it rendered)
 */
(function () {
  if (window.DefiAuditToolkit) return;

  const Lib = window.DefiRwaReportLib;
  function todayIso() { return new Date().toISOString().slice(0, 10); }

  // Modules publish asynchronously; exports stay disabled until every module
  // has reported or SETTLE_MS has passed (the rest are then `unavailable`).
  const SETTLE_MS = 6000;
  const startedAt = Date.now();
  function settled() {
    const reg = window.DefiRwaReport;
    if (!reg) return false;
    return reg.reported().length >= reg.MODULE_KEYS.length || Date.now() - startedAt >= SETTLE_MS;
  }

  function gatherSnapshot() {
    if (!Lib || !window.DefiRwaReport) throw new Error("Report snapshot library not loaded — export disabled.");
    return window.DefiRwaReport.snapshot();
  }

  // -------- PDF generation ----------------------------------------------
  function generatePdf(snap) {
    const ctor = (window.jspdf && window.jspdf.jsPDF) || window.jsPDF;
    if (!ctor) throw new Error("PDF library not loaded yet — try again in a few seconds.");
    const model = Lib.toPdfModel(snap);
    const doc = new ctor({ unit: "pt", format: "a4" });
    const PAGE_W = doc.internal.pageSize.getWidth();
    const PAGE_H = doc.internal.pageSize.getHeight();
    const M = 48;

    doc.setFillColor(15, 23, 42);
    doc.rect(0, 0, PAGE_W, 90, "F");
    doc.setTextColor(255, 255, 255);
    doc.setFontSize(22);
    doc.setFont("helvetica", "bold");
    doc.text(model.title, M, 50);
    doc.setFontSize(10);
    doc.setFont("helvetica", "normal");
    doc.setTextColor(180, 200, 230);
    doc.text("DeFi Scoring · Real-World Asset Risk Assessment", M, 70);

    let y = 120;
    if (model.watermark) {
      doc.setFillColor(254, 243, 199);
      doc.rect(M, y - 14, PAGE_W - M * 2, 22, "F");
      doc.setTextColor(146, 64, 14);
      doc.setFont("helvetica", "bold");
      doc.text(model.watermark, M + 8, y);
      doc.setFont("helvetica", "normal");
      y += 26;
    }
    doc.setTextColor(40, 40, 40);
    doc.setFontSize(10);
    model.meta.forEach(([k, v]) => { doc.text(k + ": " + v, M, y); y += 14; });
    y += 14;

    doc.setFillColor(245, 247, 252);
    doc.roundedRect(M, y, PAGE_W - M * 2, 70, 6, 6, "F");
    doc.setFontSize(11);
    doc.setTextColor(100, 116, 139);
    doc.text("COMPOSITE PORTFOLIO RISK SCORE · " + model.composite.status.toUpperCase(), M + 16, y + 22);
    doc.setFontSize(22);
    doc.setTextColor(40, 40, 40);
    doc.setFont("helvetica", "bold");
    doc.text(model.composite.text, M + 16, y + 52);
    doc.setFontSize(10);
    doc.setFont("helvetica", "normal");
    doc.setTextColor(100, 116, 139);
    doc.text(model.composite.included, PAGE_W - M - 16, y + 52, { align: "right" });
    y += 100;

    const table = (head, body, startY, fill) => {
      if (typeof doc.autoTable === "function") {
        doc.autoTable({ startY, head: [head], body, theme: "grid",
          headStyles: { fillColor: fill, textColor: 255, fontSize: 9 }, bodyStyles: { fontSize: 9 },
          margin: { left: M, right: M } });
        return doc.lastAutoTable.finalY + 20;
      }
      doc.setFontSize(9);
      [head].concat(body).forEach((r) => { doc.text(r.join("  ·  "), M, startY); startY += 13; });
      return startY + 12;
    };
    y = table(model.moduleHead, model.moduleRows, y, [30, 41, 59]);

    doc.setFontSize(13);
    doc.setFont("helvetica", "bold");
    doc.setTextColor(40, 40, 40);
    doc.text("Portfolio Holdings", M, y);
    doc.setFont("helvetica", "normal");
    if (model.holdingRows.length) {
      y = table(model.holdingHead, model.holdingRows, y + 8, [91, 140, 255]);
    } else {
      doc.setFontSize(10);
      doc.text(model.emptyHoldingsText, M, y + 18);
      y += 36;
    }

    if (y > PAGE_H - 120) { doc.addPage(); y = 60; }
    doc.setFontSize(11);
    doc.setFont("helvetica", "bold");
    doc.text("Methodology", M, y);
    doc.setFont("helvetica", "normal");
    doc.setFontSize(9);
    doc.setTextColor(80, 80, 80);
    doc.text(doc.splitTextToSize(model.methodology, PAGE_W - M * 2), M, y + 16);

    const pageCount = doc.internal.getNumberOfPages();
    for (let i = 1; i <= pageCount; i++) {
      doc.setPage(i);
      doc.setFontSize(8);
      doc.setTextColor(140, 140, 140);
      doc.text("DeFi Scoring · " + snap.generated_at + " · " + snap.schema_version +
               (model.watermark ? " · SAMPLE" : "") + " · Page " + i + " / " + pageCount,
               PAGE_W / 2, PAGE_H - 20, { align: "center" });
    }
    doc.save("RWA-Audit-Report-" + (model.watermark ? "SAMPLE-" : "") + todayIso() + ".pdf");
  }

  // -------- CSV / JSON --------------------------------------------------
  function downloadBlob(content, mime, filename) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click();
    setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 200);
  }
  function generateCsv(snap) {
    downloadBlob(Lib.toCsv(snap), "text/csv;charset=utf-8",
      "RWA-Raw-Dataset-" + (snap.watermark ? "SAMPLE-" : "") + todayIso() + ".csv");
  }
  function generateJson(snap) {
    downloadBlob(Lib.toJson(snap), "application/json",
      "RWA-Research-Export-" + (snap.watermark ? "SAMPLE-" : "") + todayIso() + ".json");
  }

  // -------- Event hook ---------------------------------------------------
  // Nothing defines window.logMarketEvent today. If it is wired later it gets
  // the snapshot's statuses and no fabricated totals; demo reports are never
  // logged as export events.
  function logEvent(snap) {
    try {
      const ev = Lib.eventFor(snap);
      if (ev && typeof window.logMarketEvent === "function") {
        window.logMarketEvent("rwa_audit_generated", ev.composite, snap.composite.tier, ev);
      }
    } catch (_) {}
  }

  // -------- UI ----------------------------------------------------------
  let lastStatus = "";
  // The message is announced (role="status"); the summary tables are not read out with it.
  function setStatus(html, accent, summary) {
    const el = document.getElementById("audit-toolkit-status");
    if (!el) return;
    lastStatus = html;
    el.innerHTML = html;
    el.style.color = accent || "var(--defi-text-dim)";
    const box = document.getElementById("audit-toolkit-summary");
    if (box) box.innerHTML = summary || "";
  }

  async function generate(format) {
    if (!settled()) {
      setStatus("Waiting for modules to report… export is enabled once they settle.");
      return null;
    }
    setStatus("Generating report…");
    try {
      const snap = gatherSnapshot();
      // In the full report one format can fail (the PDF library is loaded from a
      // CDN) without losing the others. A single format that fails is an error.
      const writers = { pdf: generatePdf, csv: generateCsv, json: generateJson };
      const done = [];
      let failure = "";
      (format === "all" ? ["pdf", "csv", "json"] : [format]).forEach((f) => {
        try { writers[f](snap); done.push(f.toUpperCase()); }
        catch (err) {
          if (format !== "all") throw err;
          console.warn("[audit-toolkit] " + f + " failed:", err);
          failure += " " + f.toUpperCase() + " not downloaded: " + String(err && err.message || err).replace(/[<>&]/g, "");
        }
      });
      if (!done.length) throw new Error(failure.trim());
      logEvent(snap);
      setStatus("Downloaded " + done.join(" + ") + "." + (failure ? " ⚠️" + failure : ""),
        snap.watermark || failure ? "#f5b042" : "#2bd4a4", Lib.toHtmlSummary(snap));
      return snap;
    } catch (err) {
      console.warn("[audit-toolkit] generate failed:", err);
      setStatus("⚠️ " + String(err && err.message || err).replace(/[<>&]/g, ""), "#fc6464");
      return null;
    }
  }

  function syncButtons() {
    const ready = settled();
    ["audit-btn-all", "audit-btn-pdf", "audit-btn-csv", "audit-btn-json"].forEach((id) => {
      const b = document.getElementById(id);
      if (b) { b.disabled = !ready; b.setAttribute("aria-disabled", String(!ready)); }
    });
    if (ready && /Waiting for modules/.test(lastStatus)) setStatus("Ready.");
    return ready;
  }

  function buildHtml() {
    return `
      <div class="defi-card" style="text-align:center;padding:36px 24px">
        <div style="font-size:11px;letter-spacing:.12em;color:#8a5cff;text-transform:uppercase;margin-bottom:8px">📤 Research export</div>
        <h3 style="font-size:22px;font-weight:700;margin:0 0 8px">RWA Research Export</h3>
        <p style="max-width:560px;margin:0 auto 24px;color:var(--defi-text-dim);font-size:14px;line-height:1.6">
          Exports what the eight RWA modules reported into a PDF, a CSV dataset and JSON, rendered from one typed
          snapshot. Each figure keeps the provenance its module states: curated research (with its review date),
          live third-party read (with source and time) or sample. Files are built in your browser; nothing is sent
          when you export. This is a research export, not an audit.
        </p>
        <div style="display:flex;gap:12px;justify-content:center;flex-wrap:wrap;margin-bottom:18px">
          <button id="audit-btn-all"  class="defi-btn defi-btn--primary" type="button" style="font-size:14px;padding:12px 22px">Generate Full Report (PDF + CSV + JSON)</button>
          <button id="audit-btn-pdf"  class="defi-btn defi-btn--ghost"   type="button" style="font-size:13px">PDF only</button>
          <button id="audit-btn-csv"  class="defi-btn defi-btn--ghost"   type="button" style="font-size:13px">CSV only</button>
          <button id="audit-btn-json" class="defi-btn defi-btn--ghost"   type="button" style="font-size:13px">JSON only</button>
        </div>
        <div id="audit-toolkit-status" role="status" style="font-size:12px;color:var(--defi-text-dim);min-height:18px">${lastStatus || "Waiting for modules to report… export is enabled once they settle."}</div>
        <div id="audit-toolkit-summary" style="font-size:12px;margin-top:10px"></div>
        <div style="margin-top:22px;padding-top:18px;border-top:1px solid rgba(148,163,184,.1);font-size:11px;color:var(--defi-text-dim);line-height:1.6;max-width:560px;margin-left:auto;margin-right:auto">
          Every export carries the schema version, each module's status, source, model and date, the composite and how many
          modules it includes, and the holdings with unpriced items listed and excluded from totals. With no wallet
          connected the export is a watermarked sample. Not investment advice.
        </div>
      </div>`;
  }

  function render() {
    const container = document.getElementById("audit-toolkit-container");
    if (!container) return;
    container.innerHTML = buildHtml();
    document.getElementById("audit-btn-all") .addEventListener("click", () => generate("all"));
    document.getElementById("audit-btn-pdf") .addEventListener("click", () => generate("pdf"));
    document.getElementById("audit-btn-csv") .addEventListener("click", () => generate("csv"));
    document.getElementById("audit-btn-json").addEventListener("click", () => generate("json"));
    if (!syncButtons()) {
      if (window.DefiRwaReport) window.DefiRwaReport.onChange(syncButtons);
      setTimeout(syncButtons, Math.max(0, SETTLE_MS - (Date.now() - startedAt)) + 50);
    }
  }

  function init() {
    if (!document.getElementById("audit-toolkit-container")) return;
    render();
  }

  window.DefiAuditToolkit = { render, generate };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
