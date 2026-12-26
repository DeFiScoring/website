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

  const MODULES = [
    ["assetRisk",           "Module 1 · Asset & Protocol Risk"],
    ["issuerDueDiligence",  "Module 2 · Issuer & Protocol Due Diligence"],
    ["legalCompliance",     "Module 3 · Legal & Regulatory Compliance"],
    ["custodyPor",          "Module 4 · Custody & Proof-of-Reserves"],
    ["oracleIntegrity",     "Module 5 · Oracle & Data Integrity"],
    ["liquidityRedemption", "Module 6 · Liquidity & Redemption Risk"],
    ["yieldRiskAdjusted",   "Module 7 · Yield & Risk-Adjusted Performance"],
    ["portfolioAggregate",  "Module 8 · Portfolio Exposure Aggregator"],
  ];
  const SCORE_UNIT = "score_300_850";

  // Shown only with no wallet connected, never under a wallet label, never in
  // a real total, never logged as an export event.
  const DEMO_HOLDINGS = [
    { asset: "BUIDL",           issuer: "BlackRock / Securitize", value_usd: 124000 },
    { asset: "OUSG",            issuer: "Ondo Finance",           value_usd:  87000 },
    { asset: "USDC",            issuer: "Circle",                 value_usd:  62000 },
    { asset: "sUSDS",           issuer: "MakerDAO / Sky",         value_usd:  41000 },
    { asset: "Centrifuge Pool", issuer: "Centrifuge",             value_usd:  32000 },
  ];
  const DEMO_WATERMARK = "SAMPLE DATA — illustrative portfolio, not a wallet and not an observation";

  const METHODOLOGY =
    "Composite is the unweighted mean of the module scores whose status is observed; modules that did not " +
    "report, withheld their score or failed are listed with their status and excluded, and the report states how " +
    "many were included. With no observed module the composite is withheld. Holdings come only from the connected " +
    "wallet's RWA scan: a scan that found nothing is an empty report, a holding with no price is listed as unpriced " +
    "and excluded from every total and share, and a scan that could not run is unavailable. With no wallet connected " +
    "the report is a watermarked sample and carries no wallet. Values are USD. Tiers: 750+ Low Risk · 650+ Moderate " +
    "Risk · 550+ Elevated Risk · <550 High Risk. Module figures are curated research summaries with their own review " +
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
    if (v == null) return "not available";
    return "$" + Number(v).toLocaleString("en-US", { maximumFractionDigits: 2 });
  }
  function totalText(s) {
    const h = s.holdings;
    if (h.total_usd == null) return "not available (" + h.total_status + ")";
    const note = { demo: " (sample)", partial: " (partial: a floor, not a complete total)", stale: " (stale)" }[h.total_status] || "";
    return usd(h.total_usd) + note;
  }
  function moduleValueText(m) { return m.value == null ? "—" : String(m.value); }
  function compositeText(c) { return c.value == null ? "withheld" : c.value + " " + c.grade + " · " + c.tier; }
  function includedText(c) { return c.included + " of " + c.of + " modules included"; }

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
    L.push("asset,issuer,value_usd,share_pct,status,as_of,source,reason,chain,contract,quantity_raw");
    h.rows.forEach((r) => row([r.asset, r.issuer, r.value_usd, r.share_pct, r.status, r.as_of, r.source, r.reason, r.chain, r.contract, r.quantity_raw]));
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
        ["Report status", s.status],
        ["Currency", s.currency],
        ["Total RWA exposure", totalText(s)],
        ["Unpriced holdings", String(s.holdings.unpriced_count)],
      ],
      composite: { text: compositeText(c), status: c.status, included: includedText(c) },
      moduleHead: ["Module", "Score", "Grade", "Status", "As of", "Source", "Model"],
      moduleRows: MODULES.map(([k]) => {
        const m = s.modules[k];
        return [m.label, moduleValueText(m), m.value == null ? "—" : gradeFor(m.value), m.status,
          m.as_of || "—", m.source || "—", m.model_version || "—"];
      }),
      holdingHead: ["Asset", "Issuer", "Contract", "Quantity (base units)", "Value (USD)", "% of total", "Status"],
      holdingRows: s.holdings.rows.map((r) => [r.asset, r.issuer || "—", r.contract || "—", r.quantity_raw || "—", usd(r.value_usd),
        r.share_pct == null ? "—" : r.share_pct.toFixed(2) + "%", r.status]),
      emptyHoldingsText: s.holdings.rows.length ? null
        : (s.holdings.status === "observed_zero" ? "Wallet scanned: no RWA holdings found."
          : s.holdings.status === "partial" ? "Wallet partly scanned: no RWA holdings found in the reads that answered (" + s.holdings.reason + ")."
          : "Holdings not available (" + s.holdings.reason + ")."),
      methodology: s.methodology,
    };
  }

  function esc(t) {
    return String(t == null ? "" : t).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
  }
  /** On-page summary; every figure carries data-field / data-status for tests and styling. */
  function toHtmlSummary(s) {
    const c = s.composite, h = s.holdings;
    const f = (field, text, status) => `<span data-field="${esc(field)}"${status ? ` data-status="${esc(status)}"` : ""}>${esc(text)}</span>`;
    const rows = MODULES.map(([k]) => {
      const m = s.modules[k];
      return `<tr data-module="${esc(k)}"><td>${esc(m.label)}</td><td>${f("module." + k, moduleValueText(m), m.status)}</td>` +
        `<td>${esc(m.status)}</td><td>${esc(m.source || "—")}</td><td>${esc(m.model_version || "—")}</td><td>${esc(m.as_of || "—")}</td></tr>`;
    }).join("");
    const hrows = h.rows.map((r, i) =>
      `<tr data-holding="${i}" data-contract="${esc(r.contract || "")}"><td>${esc(r.asset)}</td><td>${esc(r.issuer || "—")}</td>` +
      `<td>${esc(r.contract || "—")}</td><td>${esc(r.quantity_raw || "—")}</td>` +
      `<td>${f("holding." + i, usd(r.value_usd), r.status)}</td><td>${esc(r.status)}</td></tr>`).join("");
    return `<div class="rwa-report-summary" data-schema="${esc(s.schema_version)}" data-report-status="${esc(s.status)}">` +
      (s.watermark ? `<p class="rwa-report-watermark" role="note"><strong>${esc(s.watermark)}</strong></p>` : "") +
      `<p>Subject: ${f("subject", s.subject.label, s.subject.kind === "demo" ? "demo" : null)} · Currency: ${f("currency", s.currency)}</p>` +
      `<p>Total RWA exposure: ${f("total", totalText(s), h.total_status)} · Unpriced holdings: ${f("unpriced_count", String(h.unpriced_count))}</p>` +
      `<p>Composite: ${f("composite", compositeText(c), c.status)} · ${f("composite_included", includedText(c))}</p>` +
      `<div style="overflow-x:auto" tabindex="0" role="region" aria-label="Modules"><table><thead><tr><th>Module</th><th>Score</th><th>Status</th><th>Source</th><th>Model</th><th>As of</th></tr></thead><tbody>${rows}</tbody></table></div>` +
      (hrows ? `<div style="overflow-x:auto" tabindex="0" role="region" aria-label="Holdings"><table><thead><tr><th>Asset</th><th>Issuer</th><th>Contract</th><th>Quantity (base units)</th><th>Value (USD)</th><th>Status</th></tr></thead><tbody>${hrows}</tbody></table></div>`
        : `<p>${f("holdings_empty", toPdfModel(s).emptyHoldingsText, h.status)}</p>`) +
      `<p class="rwa-report-generated">Generated ${f("generated_at", s.generated_at)} · ${esc(s.schema_version)}</p></div>`;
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
    gradeFor, tierFor, usd,
  };
});
