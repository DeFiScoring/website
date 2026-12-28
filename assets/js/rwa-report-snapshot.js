/* DeFi Scoring – rwa-report-snapshot.js  (#120)
 *
 * One typed, versioned snapshot behind every RWA report format. The audit
 * toolkit used to build its PDF/CSV/JSON by regex-matching three-digit
 * numbers out of module markup and by falling back to an invented five-asset
 * "$346k" portfolio, so an export could attribute positions and scores that
 * nothing observed to a real wallet. Now:
 *
 *   • modules PUBLISH their result as data:  DefiRwaReport.publishModule(key, result)
 *   • the wallet scan PUBLISHES holdings:     DefiRwaReport.publishHoldings(result)
 *   • exports call DefiRwaReport.snapshot() and render HTML / JSON / CSV / PDF
 *     from that one object with the pure renderers below.
 *
 * A module that has not published is `unavailable` — never scraped, never
 * defaulted. Statuses are the #119 vocabulary (worker/lib/data-status.js,
 * docs/data-status.md). Schema: docs/rwa-report-snapshot.md.
 *
 * UMD: in the browser it is window.DefiRwaReport; under Node (tests) it is the
 * module export, with createRegistry() for an isolated instance.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root && !root.DefiRwaReport) root.DefiRwaReport = api.createRegistry();
  if (root) root.DefiRwaReportLib = api;
})(typeof window !== "undefined" ? window : null, function () {
  "use strict";

  const SCHEMA_VERSION = "rwa-report/1";
  const STATUS_VERSION = "1";
  const COMPOSITE_MODEL = "rwa-composite-1";
  // Mirrors worker/lib/data-status.js STATUSES; a test pins the two together.
  const STATUSES = ["observed", "observed_zero", "stale", "partial", "unavailable",
    "insufficient", "unpriced", "demo", "conflicting"];

  // [key, label in the JSON, name for people]. The last is the page's name in the
  // menu (_data/nav.yml), so that a reader finds the page a part came from.
  const MODULES = [
    ["assetRisk",           "Module 1 · Asset & Protocol Risk",             "RWA Asset Risk Score"],
    ["issuerDueDiligence",  "Module 2 · Issuer & Protocol Due Diligence",   "Issuer Due Diligence"],
    ["legalCompliance",     "Module 3 · Issuer Structure & Transfer Rules", "Issuer structure"],
    ["custodyPor",          "Module 4 · Custody & Proof-of-Reserves",       "Custody & PoR"],
    ["oracleIntegrity",     "Module 5 · Oracle & Data Integrity",           "Oracle & Data Integrity"],
    ["liquidityRedemption", "Module 6 · Liquidity & Redemption Risk",       "Liquidity & Redemption"],
    ["yieldRiskAdjusted",   "Module 7 · Yield & Risk-Adjusted Performance", "Yield & Risk-Adjusted"],
    ["portfolioAggregate",  "Module 8 · Portfolio Exposure Aggregator",     "Portfolio RWA Exposure"],
  ];
  const partName = (key) => MODULES.find((m) => m[0] === key)[2];
  const SCORE_UNIT = "score_300_850";

  // Shown only to a visitor who is signed out, never under a wallet label, never
  // in a real total, never logged as an export event.
  const DEMO_HOLDINGS = [
    { asset: "BUIDL",           issuer: "BlackRock / Securitize", value_usd: 124000 },
    { asset: "OUSG",            issuer: "Ondo Finance",           value_usd:  87000 },
    { asset: "USDC",            issuer: "Circle",                 value_usd:  62000 },
    { asset: "sUSDS",           issuer: "MakerDAO / Sky",         value_usd:  41000 },
    { asset: "Centrifuge Pool", issuer: "Centrifuge",             value_usd:  32000 },
  ];
  const DEMO_WATERMARK = "SAMPLE DATA — illustrative portfolio, not a wallet and not an observation";

  const METHODOLOGY =
    "The overall score is the unweighted mean of the parts that have a current score; parts that did not " +
    "report, withheld their score or failed are listed with their status and excluded, and the report states how " +
    "many were included. Without a scored part the overall score is withheld. Holdings come only from the RWA scan of " +
    "the wallet named in the report: a scan that found nothing is an empty report, a holding with no price is listed " +
    "as unpriced and excluded from every total and share, and a scan that could not run is unavailable. A report that " +
    "names no wallet is a watermarked sample. Values are USD. Tiers: 750+ Low Risk · 650+ Moderate Risk · 550+ " +
    "Elevated Risk · <550 High Risk. Research figures are curated research summaries with their own review " +
    "dates, not live feeds. Informational only; not investment advice. Full methodology at /methodology/.";

  const isStatus = (s) => STATUSES.indexOf(s) !== -1;
  const num = (v) => (typeof v === "number" && isFinite(v) ? v : null);

  function gradeFor(score) { return globalThis.DefiRwaGrades.gradeOf(score); }
  function tierFor(score) { return globalThis.DefiRwaGrades.tierOf(score); }
  // #119: as_of is an ISO-8601 time. A dated record ("2026-10-01") is read as
  // the start of that day in UTC: never later than the evidence says.
  function isoAsOf(v) {
    if (v == null || v === "") return null;
    const s = String(v);
    return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s + "T00:00:00.000Z" : s;
  }
  // Base-unit quantity as an exact decimal string, from a decimal string or
  // the eth_call hex word. Anything else is unknown (null), never zero.
  function rawQuantity(r) {
    const q = r.quantity_raw != null ? String(r.quantity_raw) : null;
    if (q && /^\d+$/.test(q)) return q.replace(/^0+(?=\d)/, "");
    const hex = r.rawBalance != null ? String(r.rawBalance) : null;
    if (hex && /^0x[0-9a-fA-F]+$/.test(hex) && typeof BigInt === "function") {
      try { return BigInt(hex).toString(); } catch (_) { return null; }
    }
    return null;
  }
  function shortWallet(w) { return w ? w.slice(0, 6) + "…" + w.slice(-4) : null; }

  // ---- normalisation ---------------------------------------------------------------
  function normModule(key, label, r) {
    const base = { key, label, status: "unavailable", value: null, unit: SCORE_UNIT, as_of: null,
      source: null, model_version: null, coverage: null, reason: "module_not_reported" };
    if (!r || typeof r !== "object") return base;
    const status = isStatus(r.status) ? r.status : null;
    if (!status) return Object.assign(base, { reason: "invalid_status" });
    const out = Object.assign({}, base, {
      status,
      as_of: isoAsOf(r.as_of), source: r.source || null,
      model_version: r.model_version || null,
      coverage: num(r.coverage),
      reason: r.reason || null,
    });
    const usable = status === "observed" || status === "stale" || status === "partial";
    if (usable) {
      const v = num(r.value);
      if (v == null || v < 300 || v > 850) {
        return Object.assign(out, { status: "unavailable", value: null, reason: "invalid_value" });
      }
      out.value = Math.round(v);
    }
    if (status !== "observed" && !out.reason) out.reason = "not_observed";
    if (status === "observed") out.reason = null;
    return out;
  }

  function normHoldings(h, wallet) {
    if (!wallet) {
      return {
        status: "demo", as_of: null, source: null, reason: "no_wallet_connected",
        rows: DEMO_HOLDINGS.map((r) => Object.assign({}, r, { status: "demo", as_of: null, source: null, reason: "sample" })),
      };
    }
    if (!h || typeof h !== "object" || !isStatus(h.status)) {
      return { status: "unavailable", as_of: null, source: null, reason: "holdings_not_reported", rows: [] };
    }
    if (h.status === "unavailable" || h.status === "insufficient") {
      return { status: h.status, as_of: h.as_of || null, source: h.source || null, reason: h.reason || "scan_failed", rows: [] };
    }
    const rows = (Array.isArray(h.rows) ? h.rows : []).map((r) => {
      const v = num(r.value_usd);
      const priced = v != null && v >= 0 && r.status !== "unpriced";
      return {
        asset: String(r.asset || r.symbol || "RWA"),
        issuer: r.issuer ? String(r.issuer) : null,
        // Identity and native amount (S02-042/S02-048): two tokens sharing a
        // symbol stay distinct, and an unpriced holding keeps its quantity in
        // integer base units (decimals are not in the registry, so none are
        // assumed).
        chain: r.chain ? String(r.chain) : null,
        contract: /^0x[0-9a-fA-F]{40}$/.test(r.contract || r.address || "") ? String(r.contract || r.address).toLowerCase() : null,
        quantity_raw: rawQuantity(r),
        // The same quantity in tokens, where the scan knew the decimals.
        amount: num(r.amount) != null && r.amount >= 0 ? r.amount : null,
        value_usd: priced ? v : null,
        status: priced ? (v === 0 ? "observed_zero" : (r.status === "stale" ? "stale" : "observed")) : "unpriced",
        as_of: r.as_of || h.as_of || null,
        source: r.source || h.source || null,
        reason: priced ? null : (r.reason || "no_price"),
      };
    });
    // A partial or stale scan keeps its status: a scan where some reads failed
    // and none of the answered reads found a balance is not "no holdings", and
    // a partial scan with rows is not complete (#124).
    const scanGap = h.status === "partial" || h.status === "stale" ? h.status : null;
    // A partial scan states how much of it answered (#119: partial requires a
    // coverage). A producer that did not say gets the lower bound 0, marked
    // as such, never an assumed complete scan.
    const cov = typeof h.coverage === "number" && h.coverage >= 0 && h.coverage <= 1 ? h.coverage : null;
    const coverage = !scanGap ? 1 : cov != null ? cov : scanGap === "partial" ? 0 : null;
    return {
      status: scanGap || (rows.length ? "observed" : "observed_zero"),
      coverage,
      coverage_basis: !scanGap || cov != null ? "reported" : scanGap === "partial" ? "lower_bound_not_reported" : "not_reported",
      as_of: h.as_of || null, source: h.source || null,
      reason: scanGap ? (h.reason || (scanGap === "partial" ? "some_reads_failed" : "stale_scan")) : null, rows,
    };
  }

  /**
   * Build a snapshot. Pure: same inputs, same object (generated_at passed in).
   * input: { wallet, generated_at, modules: {key: result}, holdings: result }
   */
  function buildSnapshot(input) {
    input = input || {};
    const wallet = input.wallet ? String(input.wallet).toLowerCase() : null;
    const generatedAt = input.generated_at || new Date().toISOString();
    const subject = wallet
      ? { kind: "wallet", wallet, label: shortWallet(wallet) }
      : { kind: "demo", wallet: null, label: "Sample portfolio (demo)" };

    const modules = {};
    MODULES.forEach(([key, label]) => { modules[key] = normModule(key, label, (input.modules || {})[key]); });

    const hold = normHoldings(input.holdings, wallet);
    const priced = hold.rows.filter((r) => r.value_usd != null);
    const unpricedCount = hold.rows.filter((r) => r.status === "unpriced").length;
    let total = null, totalStatus;
    if (hold.status === "unavailable" || hold.status === "insufficient") {
      totalStatus = hold.status;
    } else if (hold.status === "observed_zero") {
      total = 0; totalStatus = "observed_zero";
    } else {
      total = priced.reduce((s, r) => s + r.value_usd, 0);
      totalStatus = hold.status === "demo" ? "demo"
        : hold.status === "partial" || unpricedCount ? "partial"
        : hold.status === "stale" ? "stale"
        : (total === 0 ? "observed_zero" : "observed");
    }
    const listed = priced.length + unpricedCount;
    const totalCoverage = totalStatus === "partial"
      ? Math.round((typeof hold.coverage === "number" ? hold.coverage : 0) * (listed ? priced.length / listed : 1) * 1e4) / 1e4
      : totalStatus === "observed" || totalStatus === "observed_zero" ? 1 : null;
    hold.rows.forEach((r) => {
      r.share_pct = r.value_usd != null && total ? Number(((r.value_usd / total) * 100).toFixed(2)) : null;
    });

    const included = MODULES.map(([k]) => modules[k]).filter((m) => m.status === "observed");
    const composite = {
      model_version: COMPOSITE_MODEL,
      rule: "mean of modules with status observed",
      included: included.length,
      of: MODULES.length,
      included_modules: included.map((m) => m.key),
    };
    if (included.length) {
      const v = Math.floor(included.reduce((s, m) => s + m.value, 0) / included.length);
      Object.assign(composite, {
        status: included.length === MODULES.length ? "observed" : "partial",
        value: v, grade: gradeFor(v), tier: tierFor(v),
        reason: included.length === MODULES.length ? null : "modules_excluded",
      });
    } else {
      Object.assign(composite, { status: "insufficient", value: null, grade: null, tier: null, reason: "no_observed_module" });
    }

    let status;
    if (subject.kind === "demo") status = "demo";
    else if (totalStatus === "unavailable" && !included.length) status = "unavailable";
    else if (composite.status === "observed" && (totalStatus === "observed" || totalStatus === "observed_zero")) status = "observed";
    else status = "partial";

    // Frozen: every format of one export renders this exact record, and no
    // consumer can change it between the PDF, CSV, JSON and HTML.
    return deepFreeze({
      schema_version: SCHEMA_VERSION,
      status_version: STATUS_VERSION,
      generated_at: generatedAt,
      status,
      subject,
      currency: "USD",
      watermark: subject.kind === "demo" ? DEMO_WATERMARK : null,
      holdings: {
        status: hold.status, as_of: hold.as_of, source: hold.source, reason: hold.reason,
        coverage: typeof hold.coverage === "number" ? hold.coverage : null,
        coverage_basis: hold.coverage_basis || null,
        // Share of the scan that the total really covers: the scan's coverage
        // times the share of listed holdings that carry a price (S02-043).
        // An unpriced holding is counted here, never valued.
        total_coverage: totalCoverage,
        total_usd: total, total_status: totalStatus,
        priced_count: priced.length, unpriced_count: unpricedCount,
        rows: hold.rows,
      },
      modules,
      composite,
      methodology: METHODOLOGY,
    });
  }
  function deepFreeze(o) {
    if (o && typeof o === "object" && !Object.isFrozen(o)) {
      Object.freeze(o);
      Object.keys(o).forEach((k) => deepFreeze(o[k]));
    }
    return o;
  }

  // ---- display helpers (shared by every format so they cannot drift) ----------------
  function usd(v) {
    if (v == null) return "Not available";
    return "$" + Number(v).toLocaleString("en-US", { maximumFractionDigits: 2 });
  }
  // The page and the PDF are read by people, so they say what a status means, in
  // the labels of docs/state-vocabulary.md. The JSON and the CSV keep the codes.
  const STATUS_TEXT = { observed: "Scored", observed_zero: "Observed zero", stale: "Stale", partial: "Partial",
    unavailable: "Unavailable", insufficient: "Rating withheld", unpriced: "Unpriced", demo: "Sample data",
    conflicting: "Sources disagree" };
  // Why a module has no score, where the label alone leaves the reader guessing.
  const REASON_TEXT = {
    module_not_reported: "No answer yet",
    record_undated: "No dated record", no_evidence_record: "No dated record", issuer_profiles_undated: "Issuers not rated yet",
    no_research_record: "No issuer record", no_assigned_issuer: "No issuer record",
    // Nobody is asked for an issuer here: it follows from the wallet, or there is none.
    issuer_unassigned: "No dated record", no_asset_selected: "No asset to score",
    record_incomplete: "Record incomplete", evidence_incomplete: "Record incomplete",
    review_expired: "Review date passed", evidence_stale: "Review date passed",
    no_rwa_holdings: "No tracked token found", all_holdings_unpriced: "No token has a price",
    coverage_below_minimum: "Too few tokens can be rated", scan_incomplete: "Wallet partly read",
    render_failed: "Unavailable",
    facts_only: "Facts, no score",
  };
  function moduleStatusText(m) {
    if (m.status !== "observed" && REASON_TEXT[m.reason]) return REASON_TEXT[m.reason];
    // A failed scan has many codes. To the exposure module they all mean this.
    if (m.key === "portfolioAggregate" && m.status === "unavailable") return "Wallet not read";
    return STATUS_TEXT[m.status];
  }
  function holdingStatusText(r) { return r.status === "observed" ? "Priced" : STATUS_TEXT[r.status]; }
  function wholeStatusText(status) { return status === "observed" ? "Complete" : STATUS_TEXT[status]; }

  function totalText(s) {
    const h = s.holdings;
    if (h.total_usd == null) return "Not available";
    // A sum over no priced holding is not $0.
    if (h.unpriced_count && !h.priced_count) return "Not available (no holding has a price)";
    const gaps = [h.status === "partial" ? "part of the wallet was not read" : "",
      h.unpriced_count ? h.unpriced_count + (h.unpriced_count === 1 ? " holding has" : " holdings have") + " no price" : ""].filter(Boolean).join(" and ");
    const note = { demo: " (sample)", partial: " (at least: " + gaps + ")", stale: " (stale)" }[h.total_status] || "";
    return usd(h.total_usd) + note;
  }
  // Nothing was counted in a wallet that was not read.
  function unpricedText(h) { return h.status === "unavailable" || h.status === "insufficient" ? "Not known" : String(h.unpriced_count); }
  function emptyHoldingsText(h) {
    return h.status === "observed_zero" ? "None of the tracked RWA tokens is in this wallet."
      : h.status === "partial" ? "The wallet was read only in part. No tracked RWA token was found in the part that was read."
      : "The wallet was not read, so its RWA holdings are not known.";
  }
  // A number of tokens, or null where it is not known. Something held is never shown as 0.
  function amountText(r) {
    if (r.amount == null) return null;
    if (r.amount > 0 && r.amount < 1e-6) return "<0.000001";
    return r.amount.toLocaleString("en-US", { maximumFractionDigits: r.amount < 1 ? 6 : 2 });
  }
  function moduleValueText(m) { return m.value == null ? "—" : String(m.value); }
  function compositeText(c) { return c.value == null ? "Withheld" : c.value + " " + c.grade + " · " + c.tier; }
  function includedText(c) { return c.included + " of " + c.of + " parts included"; }
  // The names of the figures, the same on the page and in the PDF.
  const SAY = { total: "RWA value in", unpriced: "Holdings without a price", overall: "Overall score",
    part: "Part", score: "Score", status: "Status", date: "Date", holdings: "RWA holdings", amount: "Amount" };

  // ---- renderers --------------------------------------------------------------------
  function toJson(s) { return JSON.stringify(s, null, 2); }

  function csvEscape(v) {
    const t = v == null ? "" : String(v);
    return /[",\n#]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t;
  }
  function toCsv(s) {
    const L = [];
    if (s.watermark) L.push("# " + s.watermark);
    L.push("# RWA Research Export · " + s.generated_at + " · " + s.schema_version);
    L.push("");
    L.push("section,key,value,status,unit,as_of,source,model_version,coverage,reason");
    const row = (a) => L.push(a.map(csvEscape).join(","));
    row(["meta", "schema_version", s.schema_version, "", "", "", "", "", "", ""]);
    row(["meta", "status_version", s.status_version, "", "", "", "", "", "", ""]);
    row(["meta", "generated_at", s.generated_at, "", "", "", "", "", "", ""]);
    row(["meta", "report_status", s.status, s.status, "", "", "", "", "", ""]);
    row(["meta", "subject_kind", s.subject.kind, "", "", "", "", "", "", ""]);
    row(["meta", "subject", s.subject.label, "", "", "", "", "", "", ""]);
    row(["meta", "currency", s.currency, "", "", "", "", "", "", ""]);
    const h = s.holdings;
    row(["holdings", "total_usd", h.total_usd, h.total_status, "USD", h.as_of, h.source, "", "", h.reason]);
    row(["holdings", "priced_count", h.priced_count, "", "count", "", "", "", "", ""]);
    row(["holdings", "unpriced_count", h.unpriced_count, "", "count", "", "", "", "", ""]);
    row(["holdings", "total_coverage", h.total_coverage, h.total_status, "share", "", "", "", h.total_coverage, h.coverage_basis]);
    MODULES.forEach(([k]) => {
      const m = s.modules[k];
      row(["module", k, m.value, m.status, m.unit, m.as_of, m.source, m.model_version, m.coverage, m.reason]);
    });
    const c = s.composite;
    row(["composite", "score", c.value, c.status, SCORE_UNIT, "", "", c.model_version, c.included + "/" + c.of, c.reason]);
    L.push("");
    L.push("asset,issuer,value_usd,share_pct,status,as_of,source,reason,chain,contract,quantity_raw,amount");
    h.rows.forEach((r) => row([r.asset, r.issuer, r.value_usd, r.share_pct, r.status, r.as_of, r.source, r.reason, r.chain, r.contract, r.quantity_raw, r.amount]));
    return L.join("\n");
  }

  /** The table/text model the PDF is drawn from; parity is tested on this. */
  function toPdfModel(s) {
    const c = s.composite;
    return {
      title: "RWA Research Export",
      watermark: s.watermark,
      meta: [
        ["Generated", s.generated_at],
        ["Schema", s.schema_version],
        ["Subject", s.subject.label],
        ["Report status", wholeStatusText(s.status)],
        ["Currency", s.currency],
        [SAY.total + " " + s.currency, totalText(s)],
        [SAY.unpriced, unpricedText(s.holdings)],
      ],
      composite: { label: SAY.overall, text: compositeText(c), status: c.status, statusText: wholeStatusText(c.status), included: includedText(c) },
      moduleHead: [SAY.part, SAY.score, "Grade", SAY.status, SAY.date, "Source", "Model"],
      moduleRows: MODULES.map(([k]) => {
        const m = s.modules[k];
        return [partName(k), moduleValueText(m), m.value == null ? "—" : gradeFor(m.value), moduleStatusText(m),
          m.as_of || "—", m.source || "—", m.model_version || "—"];
      }),
      holdingTitle: SAY.holdings,
      holdingHead: ["Asset", "Issuer", "Contract", SAY.amount, "Quantity (base units)", "Value (USD)", "% of total", SAY.status],
      holdingRows: s.holdings.rows.map((r) => [r.asset, r.issuer || "—", r.contract || "—", amountText(r) || "—", r.quantity_raw || "—", usd(r.value_usd),
        r.share_pct == null ? "—" : r.share_pct.toFixed(2) + "%", holdingStatusText(r)]),
      emptyHoldingsText: s.holdings.rows.length ? null : emptyHoldingsText(s.holdings),
      methodology: s.methodology,
    };
  }

  function esc(t) {
    return String(t == null ? "" : t).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
  }
  function whenHtml(iso, withTime, attrs) {
    if (!iso) return "—";
    const text = withTime ? String(iso).slice(0, 16).replace("T", " ") + " UTC" : String(iso).slice(0, 10);
    return `<time${attrs || ""} datetime="${esc(iso)}" style="white-space:nowrap">${esc(text)}</time>`;
  }

  /**
   * On-page summary, in words. The codes of each part and holding are on its row
   * (data-status, data-source, data-model, data-as-of), for tests and styling.
   */
  function toHtmlSummary(s) {
    const c = s.composite, h = s.holdings;
    const f = (field, text, status) => `<span data-field="${esc(field)}"${status ? ` data-status="${esc(status)}"` : ""}>${esc(text)}</span>`;
    const DIM = "color:var(--defi-text-dim)";
    // The gaps shrink with the screen, so that both tables fit a phone of 320 px.
    const cell = "padding:9px clamp(8px,1vw,12px) 9px 0;border-bottom:1px solid var(--defi-border);text-align:left;vertical-align:top";
    const right = cell + ";padding-right:clamp(10px,2vw,20px);text-align:right;white-space:nowrap";
    const th = (text, style) => `<th scope="col" style="${style || cell};font-size:12px;font-weight:600;${DIM}">${text}</th>`;
    const table = 'style="width:100%;border-collapse:collapse;font-size:13px;overflow-wrap:break-word"';
    const title = (text, id) => `<h3${id ? ` id="${id}"` : ""} style="margin:20px 0 8px;font-size:14px;font-weight:600">${text}</h3>`;
    const fact = (name, html) => `<div style="min-width:0"><dt style="font-size:12px;${DIM}">${name}</dt><dd style="margin:2px 0 0;font-weight:600;overflow-wrap:anywhere">${html}</dd></div>`;

    // Without any score, a column for it would only hold dashes.
    const scored = MODULES.some(([k]) => s.modules[k].value != null);
    const rows = MODULES.map(([k]) => {
      const m = s.modules[k];
      return `<tr data-module="${esc(k)}" data-status="${esc(m.status)}" data-source="${esc(m.source || "")}" data-model="${esc(m.model_version || "")}" data-as-of="${esc(m.as_of || "")}">` +
        `<th scope="row" style="${cell};font-weight:500">${esc(partName(k))}</th>` +
        (scored ? `<td style="${right}">${f("module." + k, moduleValueText(m), m.status)}</td>` : "") +
        `<td style="${cell}">${esc(moduleStatusText(m))}</td><td style="${cell};padding-right:0;font-size:12px;${DIM}">${whenHtml(m.as_of)}</td></tr>`;
    }).join("");
    const hrows = h.rows.map((r, i) =>
      `<tr data-holding="${i}" data-contract="${esc(r.contract || "")}" data-quantity="${esc(r.quantity_raw || "")}" data-status="${esc(r.status)}">` +
      `<th scope="row" style="${cell};font-weight:500">${f("holding." + i + ".asset", r.asset)}` +
      `<span style="display:flex;flex-wrap:wrap;gap:0 10px;margin-top:2px;font-size:12px;font-weight:400;${DIM}">${f("holding." + i + ".issuer", r.issuer || "Issuer not known")}` +
      (r.contract ? ` <span style="white-space:nowrap">${esc(shortWallet(r.contract))}</span>` : "") + `</span></th>` +
      `<td style="${right}">${f("holding." + i, usd(r.value_usd), r.status)}` +
      (r.amount == null ? "" : `<br><span style="font-size:12px;${DIM}">${f("holding." + i + ".amount", amountText(r))} ${esc(r.asset)}</span>`) + `</td><td style="${cell};padding-right:0">${esc(holdingStatusText(r))}</td></tr>`).join("");
    return `<div class="rwa-report-summary" data-schema="${esc(s.schema_version)}" data-report-status="${esc(s.status)}">` +
      title("What the files hold") +
      (s.watermark ? `<p class="rwa-report-watermark" role="note" style="margin:0 0 14px"><strong>${esc(s.watermark)}</strong></p>` : "") +
      `<dl style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,190px),1fr));gap:12px 24px;margin:0 0 12px;font-size:13px">` +
      fact(s.subject.kind === "demo" ? "For" : "Wallet", f("subject", s.subject.label, s.subject.kind === "demo" ? "demo" : null)) +
      fact(`${SAY.total} ${f("currency", s.currency)}`, f("total", totalText(s), h.total_status)) +
      fact(SAY.unpriced, f("unpriced_count", unpricedText(h))) +
      fact(SAY.overall, f("composite", compositeText(c), c.status) + ` <span style="font-weight:400;${DIM}">· ${f("composite_included", includedText(c))}</span>`) +
      `</dl>` +
      `<table aria-label="Parts of the export" ${table}><thead><tr>${th(SAY.part)}${scored ? th(SAY.score, right) : ""}${th(SAY.status)}${th(SAY.date, cell + ";padding-right:0")}</tr></thead><tbody>${rows}</tbody></table>` +
      title(SAY.holdings, "rwa-report-holdings") +
      (hrows ? `<div style="overflow-x:auto" tabindex="0" role="region" aria-labelledby="rwa-report-holdings"><table ${table}><thead><tr>${th("Token and issuer")}${th(h.rows.some((r) => r.amount != null) ? `Value and ${SAY.amount.toLowerCase()}` : "Value", right)}${th(SAY.status, cell + ";padding-right:0")}</tr></thead><tbody>${hrows}</tbody></table></div>`
        : `<p style="margin:0">${f("holdings_empty", emptyHoldingsText(h), h.status)}</p>`) +
      `<p class="rwa-report-generated" style="margin:14px 0 0;font-size:12px;${DIM}">Prepared ${whenHtml(s.generated_at, true, ' data-field="generated_at"')}</p></div>`;
  }

  /** Telemetry payload: never for demo, never a fabricated total. */
  function eventFor(s) {
    if (s.subject.kind !== "wallet") return null;
    return {
      schema_version: s.schema_version, report_status: s.status,
      composite: s.composite.value, composite_status: s.composite.status, modules_included: s.composite.included,
      holdings: s.holdings.rows.length, unpriced: s.holdings.unpriced_count,
      total_usd: s.holdings.total_status === "observed" || s.holdings.total_status === "observed_zero" ? s.holdings.total_usd : null,
      total_status: s.holdings.total_status,
    };
  }

  // The pages behind the research modules. Each reports how many of its records have a date and a source.
  const RESEARCH_PAGES = ["issuer-due-diligence", "legal-compliance", "custody-por", "oracle-integrity", "liquidity-redemption", "yield-risk-adjusted"];
  /** How many of them are usable: 0 only when every page said so, null while that is not known. */
  function datedRecords(pages) {
    const banner = window.DefiRwaProvenance;
    const counts = pages.map((p) => (banner && banner.usableRecords ? banner.usableRecords(p) : null));
    if (counts.some((n) => n > 0)) return counts.reduce((sum, n) => sum + (n || 0), 0);
    return counts.every((n) => n === 0) ? 0 : null;
  }

  // ---- registry ---------------------------------------------------------------------
  // The wallet the page describes. For a visitor who is signed in the account
  // decides; an address another script left counts only without a session.
  function pageAddress() {
    if (typeof window === "undefined") return null;
    const dw = window.DefiWallet;
    const page = dw && typeof dw.pageWallet === "function" ? dw.pageWallet() : null;
    if (page && (page.wallet || page.status !== "signed-out")) return page.wallet;
    return (dw && dw.address) || window.userWallet || null;
  }
  // What was read for another wallet (it was switched a moment ago) is not this one's.
  // A module that rates the wallet names it, null for none; a research record has none to name.
  const same = (a, b) => String(a || "").toLowerCase() === String(b || "").toLowerCase();
  function holdingsOf(wallet, holdings) {
    return holdings && holdings.wallet && wallet && !same(holdings.wallet, wallet) ? null : holdings;
  }
  function modulesOf(wallet, modules) {
    return Object.keys(modules).reduce((out, k) => {
      if (modules[k].wallet === undefined || same(modules[k].wallet, wallet)) out[k] = modules[k];
      return out;
    }, {});
  }

  function createRegistry(opts) {
    const env = opts || {};
    const modules = {};
    let holdings = null;
    const listeners = [];
    const emit = () => listeners.slice().forEach((fn) => { try { fn(); } catch (_) {} });
    return {
      MODULE_KEYS: MODULES.map((m) => m[0]),
      publishModule(key, result) {
        if (!MODULES.some((m) => m[0] === key)) throw new Error("unknown RWA report module: " + key);
        modules[key] = Object.assign({}, result);
        emit();
      },
      publishHoldings(result) { holdings = Object.assign({}, result); emit(); },
      reported() { return Object.keys(modulesOf(pageAddress(), modules)); },
      onChange(fn) { listeners.push(fn); },
      reset() { Object.keys(modules).forEach((k) => delete modules[k]); holdings = null; },
      snapshot(extra) {
        const w = (extra && "wallet" in extra) ? extra.wallet : pageAddress();
        return buildSnapshot({
          wallet: w, generated_at: extra && extra.generated_at,
          modules: modulesOf(w, modules), holdings: holdingsOf(w, holdings), now: env.now,
        });
      },
    };
  }

  return {
    SCHEMA_VERSION, STATUS_VERSION, STATUSES, MODULES, DEMO_WATERMARK, METHODOLOGY,
    buildSnapshot, toJson, toCsv, toPdfModel, toHtmlSummary, eventFor, createRegistry,
    gradeFor, tierFor, usd, partName, RESEARCH_PAGES, datedRecords,
  };
});
