/* DeFi Scoring – rwa-audit-toolkit.js
 *
 * The RWA research export (/dashboard/audit-toolkit/).
 *
 * Renders one typed report snapshot (assets/js/rwa-report-snapshot.js, #120)
 * as an on-page summary, a PDF, a CSV and a JSON file. Modules publish their
 * results to window.DefiRwaReport; nothing here reads module markup, and
 * nothing invents a holding or a score. A module that has not reported is
 * `unavailable`; for a visitor who is signed out the report is a watermarked sample.
 *
 * The summary stands above the buttons as soon as the modules have answered, so
 * the reader knows what the files will hold before making them. When nothing has
 * a result the page says so, and the buttons say that the files hold none.
 *
 * Public API:
 *   window.DefiAuditToolkit.render()         -> void
 *   window.DefiAuditToolkit.generate(format) -> Promise<object|null>  format: "pdf" | "csv" | "json" | "all"
 *                                                 (the snapshot in the files, null when none was made)
 */
(function () {
  if (window.DefiAuditToolkit) return;

  const Lib = window.DefiRwaReportLib;
  const RWA = window.DefiRWAScoreLib;   // rwa-asset-score.js reads the wallet and words its states
  function todayIso() { return new Date().toISOString().slice(0, 10); }

  // -------- PDF generation ----------------------------------------------
  function generatePdf(snap) {
    const ctor = (window.jspdf && window.jspdf.jsPDF) || window.jsPDF;
    if (!ctor) throw Object.assign(new Error("PDF library not loaded"), { notLoaded: true });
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
    model.meta.forEach(([k, v]) => {
      const lines = doc.splitTextToSize(k + ": " + v, PAGE_W - M * 2);   // a total that names its gaps can be long
      doc.text(lines, M, y);
      y += 14 * lines.length;
    });
    y += 14;

    doc.setFillColor(245, 247, 252);
    doc.roundedRect(M, y, PAGE_W - M * 2, 70, 6, 6, "F");
    doc.setFontSize(11);
    doc.setTextColor(100, 116, 139);
    doc.text("COMPOSITE PORTFOLIO RISK SCORE · " + model.composite.statusText.toUpperCase(), M + 16, y + 22);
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
    doc.save("RWA-Research-Export-" + (model.watermark ? "SAMPLE-" : "") + todayIso() + ".pdf");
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

  // -------- What there is to export -------------------------------------
  // Modules publish asynchronously. The export is ready when every module has
  // reported or SETTLE_MS has passed (the rest are then `unavailable`). The
  // wallet scan has its own time limits and always answers in the end: until
  // then its modules are on their way, not missing.
  const SETTLE_MS = 6000;
  const SCAN_MS = 65000;
  let since = Date.now();   // when the page learned which wallet it is about
  let hadWallet = false;

  function pageOf() {
    const dw = window.DefiWallet;
    return dw && typeof dw.pageWallet === "function" ? dw.pageWallet() : { status: "signed-out", wallet: null };
  }
  function scanRunning(page) {
    const score = window.DefiRWAScore;
    if (!page.wallet || !score) return false;
    return !score.walletScan || String(score.walletScan.wallet).toLowerCase() !== String(page.wallet).toLowerCase();
  }
  function settled(page) {
    if (page.status === "checking") return false;
    const reg = window.DefiRwaReport;
    return reg.reported().length >= reg.MODULE_KEYS.length || Date.now() - since >= (scanRunning(page) ? SCAN_MS : SETTLE_MS);
  }

  // The pages behind the research modules. Each reports how many of its records have a date and a source.
  const RESEARCH = ["issuer-due-diligence", "legal-compliance", "custody-por", "oracle-integrity", "liquidity-redemption", "yield-risk-adjusted"];
  /** How many of them are usable: 0 only when every page said so, null while that is not known. */
  function datedRecords(pages) {
    const banner = window.DefiRwaProvenance;
    const counts = pages.map((p) => (banner && banner.usableRecords ? banner.usableRecords(p) : null));
    if (counts.some((n) => n > 0)) return counts.reduce((sum, n) => sum + (n || 0), 0);
    return counts.every((n) => n === 0) ? 0 : null;
  }

  /**
   * What the page can offer now: { stage, title, said, snap }.
   *   loading  the session, the wallet or a module has not answered yet
   *   blocked  there is no wallet to export, and a sample would be taken for one
   *   sample   signed out: the files hold the marked sample
   *   empty    nothing has a result, so the files would hold none
   *   ready    there is something to export
   * `said` is what to tell the reader above the summary, as options for
   * DefiStatus.block(). `snap` is there when files can be made.
   */
  function offer() {
    if (!Lib || !RWA || !window.DefiRwaReport) {
      return { stage: "blocked", title: "Export not available", said: { state: "error",
        detail: "Part of this page did not load, so no file can be made. Reload the page to try again." } };
    }
    const page = pageOf();
    if (page.wallet) hadWallet = true;
    if (page.status === "none-linked") {
      return { stage: "blocked", title: "Nothing to export yet", said: { state: "empty", title: "No linked wallet",
        detail: "Link a wallet to your account to export what the RWA pages show for it.",
        action: { label: "Link a wallet", attr: "data-link-wallet", primary: true } } };
    }
    if (page.status === "unreadable") return { stage: "blocked", title: "Export not available", said: RWA.walletState(page) };

    const snap = window.DefiRwaReport.snapshot();
    const wallet = snap.subject.wallet;
    const signIn = RWA.walletState({ status: "signed-out" }).action;
    if (page.status === "signed-out" && !wallet && hadWallet) {
      return { stage: "blocked", title: "Nothing to export yet", said: { state: "signed-out", action: signIn,
        detail: "Once you are signed in, this page exports what the RWA pages show for your wallet." } };
    }
    if (!settled(page)) return waiting(page);
    if (!wallet) {
      return { stage: "sample", title: "Sample export", snap, said: { state: "demo", title: "You are not signed in", action: signIn,
        detail: "The files hold an invented portfolio, and each one is marked as a sample. Sign in to export your own wallet." } };
    }
    const scan = window.DefiRWAScore && !scanRunning({ wallet }) ? window.DefiRWAScore.walletScan : snap.holdings;
    const said = RWA.walletState({ status: "wallet", wallet }, scan);
    if (snap.holdings.rows.length || Lib.MODULES.some(([k]) => snap.modules[k].value != null)) {
      return { stage: "ready", title: "Ready to export", said, snap };
    }
    // The wallet was read and holds none of the tokens: then the records are what is missing.
    const noRecords = snap.holdings.status === "observed_zero" && datedRecords(RESEARCH) === 0;
    return { stage: "empty", title: "Nothing to export yet", snap, said: noRecords ? {
      state: "insufficient", title: "No issuer has a dated research record yet",
      detail: "The records are being reviewed, and none of the tracked RWA tokens is in this wallet. The files would list each part without a result.",
      action: { label: "See RWA market data", href: "/dashboard/rwa-asset-score/" } } : said };
  }
  function waiting(page) {
    return { stage: "loading", title: "Getting the export ready", said: { state: "loading",
      detail: page.status === "checking" ? "Checking whether you are signed in."
        : page.wallet ? "Reading your wallet and collecting the parts." : "Collecting the parts." } };
  }

  // -------- UI ----------------------------------------------------------
  const FILES = {
    ready:  { name: "Files",                 all: "Download PDF, CSV and JSON" },
    sample: { name: "Sample files",          all: "Download sample files" },
    empty:  { name: "Files without results", all: "Download files without results" },
  };
  const BUTTONS = { "audit-btn-all": "all", "audit-btn-pdf": "pdf", "audit-btn-csv": "csv", "audit-btn-json": "json" };
  const byId = (id) => document.getElementById(id);

  // The outcome of a download. It is announced (role="status").
  function setStatus(text, tone) {
    const el = byId("audit-toolkit-status");
    if (!el) return;
    el.textContent = text;
    el.style.color = tone ? "var(--tok-status-" + tone + ")" : "";
  }

  let shown = {};      // what is on the page, so that only what changed is written
  let quiet = false;   // Try again announces its own outcome

  function write(part, key, put) {
    if (shown[part] === key) return;
    shown[part] = key;
    put();
  }

  function draw(view) {
    const now = view || offer();
    if (!byId("audit-toolkit-title")) return now;
    const S = window.DefiStatus, before = shown.stage, said = now.said, snap = now.snap;

    write("title", now.title, () => { byId("audit-toolkit-title").textContent = now.title; });
    write("said", JSON.stringify(said || null), () => {
      const box = byId("audit-toolkit-state");
      if (S) box.innerHTML = said ? S.block(said.state, said) : "";
      else box.textContent = said ? said.detail : "";
    });
    // Only its time differs from one snapshot to the next, so without other news the
    // summary stays, and with it the time of the files that were made from it.
    if (view) shown.summary = null;
    write("summary", snap ? JSON.stringify([snap.subject, snap.holdings, snap.modules]) : "", () => {
      byId("audit-toolkit-summary").innerHTML = snap ? Lib.toHtmlSummary(snap) : "";
    });
    write("stage", now.stage, () => {
      const files = FILES[now.stage] || FILES.ready;
      const box = byId("audit-toolkit-files");
      box.style.display = now.stage === "blocked" ? "none" : "flex";
      byId("audit-toolkit-note").style.display = now.stage === "blocked" ? "none" : "";
      box.setAttribute("aria-label", files.name);
      byId("audit-btn-all").textContent = files.all;
      byId("audit-btn-all").className = "defi-btn defi-btn--" + (now.stage === "ready" ? "primary" : "ghost");
      Object.keys(BUTTONS).forEach((id) => {
        byId(id).disabled = !snap;
        byId(id).setAttribute("aria-disabled", String(!snap));
      });
      byId("audit-toolkit-container").setAttribute("aria-busy", String(now.stage === "loading"));
      if (before === "loading" && !quiet && S && document.body) S.announce(document.body, heard(now));
    });
    const banner = window.DefiRwaProvenance;
    if (banner && banner.setUsableRecords) banner.setUsableRecords("audit-toolkit", datedRecords(RESEARCH.concat("rwa-asset-score")));
    return now;
  }
  function heard(now) {
    return now.title + "." + (now.said && RWA ? " " + RWA.spoken(now.said) : "");
  }

  const NAMES = { pdf: "PDF", csv: "CSV", json: "JSON" };
  const listed = (names) => (names.length < 2 ? names.join("") : names.slice(0, -1).join(", ") + " and " + names[names.length - 1]);

  async function generate(format) {
    const now = offer();
    if (!now.snap) {
      if (now.stage === "loading") setStatus("The export is not ready yet. Nothing was downloaded.");
      return null;
    }
    const writers = { pdf: generatePdf, csv: generateCsv, json: generateJson };
    const done = [], failed = [];
    let notLoaded = false;
    // One format can fail (the PDF library is loaded from a CDN) without losing the others.
    (format === "all" ? Object.keys(NAMES) : [format]).forEach((f) => {
      try { writers[f](now.snap); done.push(NAMES[f]); }
      catch (err) {
        console.warn("[audit-toolkit] " + f + " failed:", err);
        failed.push(NAMES[f] || f);
        notLoaded = notLoaded || Boolean(err && err.notLoaded);
      }
    });
    const one = done.length === 1;
    const holds = now.stage === "sample" ? (one ? " It holds" : " They hold") + " sample data, not a wallet."
      : now.stage === "empty" ? (one ? " It holds" : " They hold") + " no results." : "";
    setStatus([
      done.length ? "Downloaded " + listed(done) + "." + holds : "",
      failed.length ? "The " + listed(failed) + " could not be made" + (notLoaded ? " because part of this page did not load. Reload the page, then try again." : ". Try again.") : "",
      done.length ? "" : "Nothing was downloaded.",
    ].filter(Boolean).join(" "), failed.length ? "warn" : now.stage === "ready" ? "ok" : "");
    if (!done.length) return null;
    logEvent(now.snap);
    draw(now);   // the summary and its time are those of the files
    return now.snap;
  }

  function buildHtml() {
    const button = (id, text) => `<button id="${id}" class="defi-btn defi-btn--ghost" type="button" style="min-height:44px" disabled aria-disabled="true">${text}</button>`;
    return `
      <section class="defi-card" data-part="export" aria-labelledby="audit-toolkit-title">
        <h2 id="audit-toolkit-title" style="margin:0 0 12px;font-size:20px;font-weight:700"></h2>
        <div id="audit-toolkit-state"></div>
        <div id="audit-toolkit-summary"></div>
        <div id="audit-toolkit-files" role="group" style="display:flex;gap:10px;flex-wrap:wrap;margin-top:18px">
          ${button("audit-btn-all", FILES.ready.all)}
          ${button("audit-btn-pdf", "PDF only")}
          ${button("audit-btn-csv", "CSV only")}
          ${button("audit-btn-json", "JSON only")}
        </div>
        <p id="audit-toolkit-status" role="status" style="margin:12px 0 0;font-size:13px"></p>
        <p id="audit-toolkit-note" style="margin:12px 0 0;font-size:12px;color:var(--defi-text-dim);line-height:1.6">
          The files also give the source and the model version of each part. Holdings without a price are listed
          and left out of the total. Not investment advice.
        </p>
      </section>`;
  }

  // Reads the wallet again. What the modules then report redraws the summary; the
  // market data of one part can take longer and is not waited for.
  async function refresh() {
    quiet = true;
    try {
      await new Promise((done) => {
        window.addEventListener("defi:rwa:wallet-scan", done, { once: true });
        window.DefiRWAScore.refresh().then(done, done);
      });
    } finally { quiet = false; }
    shown.said = null;   // the pressed button says "Refreshing…", and with the same outcome it would keep saying so
    draw();
  }

  function walletChanged() {
    since = Date.now();
    setStatus("");
    draw();
    [SETTLE_MS, SCAN_MS].forEach((ms) => setTimeout(() => draw(), ms + 50));
  }

  function render(view) {
    const container = byId("audit-toolkit-container");
    if (!container) return;
    container.innerHTML = buildHtml();
    Object.keys(BUTTONS).forEach((id) => byId(id).addEventListener("click", () => generate(BUTTONS[id])));
    shown = {};
    draw(view);
  }

  function init() {
    const container = byId("audit-toolkit-container");
    if (!container) return;
    render();
    if (window.DefiRwaReport) window.DefiRwaReport.onChange(() => draw());
    if (RWA) RWA.bindRefresh(container, refresh, () => heard(offer()));
    const dw = window.DefiWallet;
    if (dw && typeof dw.onPageWallet === "function") dw.onPageWallet(walletChanged);
    else walletChanged();
  }

  window.DefiAuditToolkit = { render: () => render(), generate };

  // The session and wallet scripts of the page come after this one. Asked before
  // they are there, the page would take everybody for a visitor who is signed out.
  if (document.readyState === "complete") {
    init();
  } else {
    render(waiting({ status: "checking" }));
    document.addEventListener("DOMContentLoaded", init);
  }
})();
