/* DeFi Scoring – rwa-asset-score.js
 *
 * RWA Asset Risk Score. Pulls the RWA protocol list from DeFiLlama, scans the
 * connected wallet for tracked RWA tokens, and scores an asset 300–850 ONLY
 * from dated evidence records (assets/data/rwa-evidence.json).
 *
 * Evidence rule (#121, docs/rwa-asset-score.md):
 *   • Six factors: TVL & liquidity (from the feed) and issuer, NAV, redemption,
 *     custody and oracle (each from its own dated, sourced evidence record).
 *   • A factor without its own record is `insufficient` and earns no points.
 *     Issuer reputation never awards oracle points; category never awards
 *     redemption points.
 *   • A record past its review date (or older than max_age_days) is `stale`:
 *     shown, flagged, and not counted.
 *   • The overall score, grade and tier are published only when all six
 *     factors are observed. Otherwise the score is withheld and the missing
 *     evidence is listed.
 *   • No issuer is ever assumed. The active issuer comes from a held token's
 *     registry entry or from an evidence record — never from a hard-coded
 *     leader or a substring of a protocol name. With neither, it is null.
 *
 * Public API:
 *   window.DefiRWAScore.render() / refresh()
 *   window.DefiRWAScore.activeIssuer   string | null
 *   window.DefiRWAScore.walletScan     { status, rows, as_of, source, reason, failed_calls }
 *   window.DefiRWAScore.walletAssets   walletScan.rows (back-compat)
 *   window.DefiRWAScore.result         the last scored result (or null)
 *   window.DefiRWAScoreLib             pure functions, for tests
 *
 * Publishes module "assetRisk" and the holdings to window.DefiRwaReport when
 * present (#120). Emits `defi:rwa:issuer` with issuer null when unassigned.
 */
(function () {
  if (window.DefiRWAScore) return;

  const MODEL_VERSION = "rwa-asset-2";
  const EVIDENCE_URL = "/assets/data/rwa-evidence.json";
  const FEED_URL = "https://api.llama.fi/protocols";
  const FEED_SOURCE = "defillama:protocols";

  // -------- Tracked RWA tokens (lowercase address -> registry entry) -------
  // A curated token registry, keyed by contract address. The issuer here is
  // the one named in the token's own documents; it identifies WHO to look up
  // evidence for, and earns no points by itself.
  const RWA_TOKENS = {
    "0x7712c34205737192402172409a8f7ccef8aa2aec": { symbol: "BUIDL", name: "BlackRock USD Institutional Digital Liquidity", issuer: "BlackRock / Securitize", category: "Tokenized Treasury", chain: "ethereum" },
    "0x1abaea1f7c830bd89acc67ec4af516284b1bc33c": { symbol: "EURC",  name: "Euro Coin",                                       issuer: "Circle",                category: "Stablecoin",         chain: "ethereum" },
    "0x83f20f44975d03b1b09e64809b757c47f942beea": { symbol: "sDAI",  name: "Savings DAI",                                     issuer: "MakerDAO / Sky",        category: "Tokenized Treasury", chain: "ethereum" },
    "0x96f6ef951840721adbf46ac996b59e0235cb985c": { symbol: "USDY",  name: "Ondo USDY",                                       issuer: "Ondo Finance",          category: "Tokenized Treasury", chain: "ethereum" },
    "0x6c3f90f043a72fa612cbac8115ee7e52bde6e490": { symbol: "OUSG",  name: "Ondo Short-Term US Treasuries",                   issuer: "Ondo Finance",          category: "Tokenized Treasury", chain: "ethereum" },
    "0x0000206329b97db379d5e1bf586bbdb969c63274": { symbol: "USDA",  name: "USD.ai",                                          issuer: "Angle Labs",            category: "Stablecoin",         chain: "ethereum" },
    "0xdb25f211ab05b1c97d595516f45794528a807ad8": { symbol: "EURS",  name: "STASIS EURO",                                     issuer: "STASIS",                category: "Stablecoin",         chain: "ethereum" },
    "0xa3931d71877c0e7a3148cb7eb4463524fec27fbd": { symbol: "sUSDS", name: "Sky Savings USDS",                                issuer: "Sky",                   category: "Tokenized Treasury", chain: "ethereum" },
  };

  // -------- Factor model ----------------------------------------------------
  const BASE = 300;
  const FACTORS = [
    { key: "tvl",        label: "TVL & Liquidity",  max: 130, from: "feed" },
    { key: "issuer",     label: "Issuer",           max: 90,  from: "evidence" },
    { key: "nav",        label: "NAV & Reserves",   max: 80,  from: "evidence" },
    { key: "redemption", label: "Redemption Path",  max: 90,  from: "evidence" },
    { key: "custody",    label: "Custody",          max: 80,  from: "evidence" },
    { key: "oracle",     label: "Oracle Integrity", max: 80,  from: "evidence" },
  ];
  const RATING = { strong: 1, adequate: 0.6, weak: 0.25, fail: 0 };
  const DAY_MS = 86400000;
  const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

  function tvlPoints(tvl) {
    if (tvl >= 5e9) return 130;
    if (tvl >= 2e9) return 115;
    if (tvl >= 1e9) return 95;
    if (tvl >= 5e8) return 75;
    if (tvl >= 1e8) return 50;
    if (tvl >= 1e7) return 25;
    return 5;
  }
  function isNum(n) { return typeof n === "number" && isFinite(n); }
  function dateMs(s) {
    if (typeof s !== "string" || !ISO_DATE.test(s)) return null;
    const t = Date.parse(s + "T00:00:00Z");
    return isNaN(t) ? null : t;
  }

  function evaluateTvl(tvl, asOf) {
    const f = FACTORS[0];
    if (!isNum(tvl) || tvl < 0) {
      return { key: f.key, label: f.label, max: f.max, status: "unavailable", points: null,
        as_of: null, source: null, reason: "tvl_missing" };
    }
    return { key: f.key, label: f.label, max: f.max, status: tvl === 0 ? "observed_zero" : "observed",
      points: tvlPoints(tvl), as_of: asOf || null, source: FEED_SOURCE, reason: null };
  }

  function evaluateEvidence(def, rec, nowMs, maxAgeDays) {
    const base = { key: def.key, label: def.label, max: def.max, points: null, as_of: null, source: null };
    if (!rec || typeof rec !== "object") return Object.assign(base, { status: "insufficient", reason: "no_evidence" });
    const asOf = dateMs(rec.as_of);
    const hasSource = typeof rec.source === "string" && rec.source.trim().length > 0;
    if (asOf == null || !hasSource || !(rec.rating in RATING)) {
      return Object.assign(base, { status: "insufficient", reason: "evidence_incomplete",
        as_of: asOf != null ? rec.as_of : null, source: hasSource ? rec.source : null });
    }
    if (asOf > nowMs + DAY_MS) {
      return Object.assign(base, { status: "insufficient", reason: "evidence_future_dated", as_of: rec.as_of, source: rec.source });
    }
    const points = Math.round(def.max * RATING[rec.rating]);
    const reviewBy = dateMs(rec.review_by);
    const expired = (reviewBy != null && reviewBy < nowMs) || (nowMs - asOf) > maxAgeDays * DAY_MS;
    return Object.assign(base, {
      status: expired ? "stale" : "observed",
      reason: expired ? "review_expired" : null,
      points, rating: rec.rating, as_of: rec.as_of, review_by: rec.review_by || null, source: rec.source,
    });
  }

  function gradeOf(score) { return globalThis.DefiRwaGrades.gradeOf(score); }
  function tierOf(score) { return globalThis.DefiRwaGrades.tierOf(score); }

  /**
   * Score one asset from its evidence record and observed TVL.
   * input: { record: evidence record | null, tvl: number | null, tvl_as_of, now: ms, max_age_days }
   * Returns { status, score, grade, tier, factors, missing, reason, coverage, as_of, model_version }.
   * status: observed (all six factors observed: score published),
   *         partial (some observed: factors shown, score withheld),
   *         insufficient (none observed: score withheld).
   */
  function scoreAsset(input) {
    const now = isNum(input && input.now) ? input.now : Date.now();
    const maxAge = isNum(input && input.max_age_days) ? input.max_age_days : 365;
    const rec = (input && input.record) || null;
    const ev = (rec && rec.factors) || {};
    const factors = [evaluateTvl(input && input.tvl, input && input.tvl_as_of)]
      .concat(FACTORS.slice(1).map((d) => evaluateEvidence(d, ev[d.key], now, maxAge)));
    const counted = factors.filter((f) => f.status === "observed" || f.status === "observed_zero");
    const missing = factors.filter((f) => !(f.status === "observed" || f.status === "observed_zero"))
      .map((f) => ({ key: f.key, label: f.label, status: f.status, reason: f.reason }));
    const dates = factors.map((f) => f.as_of).filter(Boolean).sort();
    const out = {
      model_version: MODEL_VERSION,
      factors, missing,
      coverage: Number((counted.length / factors.length).toFixed(4)),
      as_of: dates.length ? dates[0] : null,   // the oldest evidence the number rests on
      score: null, grade: null, tier: null,
    };
    if (!missing.length) {
      const score = Math.min(850, Math.max(300, BASE + counted.reduce((s, f) => s + f.points, 0)));
      return Object.assign(out, { status: "observed", reason: null, score, grade: gradeOf(score), tier: tierOf(score) });
    }
    const anyStale = missing.some((m) => m.status === "stale");
    const reason = !rec ? "no_evidence_record" : anyStale ? "evidence_stale" : "evidence_incomplete";
    return Object.assign(out, { status: counted.length ? "partial" : "insufficient", reason });
  }

  // -------- Evidence lookup -------------------------------------------------
  function normEvidence(doc) {
    if (!doc || typeof doc !== "object" || !Array.isArray(doc.assets)) {
      return { status: "unavailable", reason: "evidence_malformed", assets: [], max_age_days: 365, dataset_version: null };
    }
    return {
      status: doc.assets.length ? "observed" : "observed_zero",
      reason: null,
      assets: doc.assets.filter((a) => a && typeof a === "object"),
      max_age_days: isNum(doc.max_age_days) && doc.max_age_days > 0 ? doc.max_age_days : 365,
      dataset_version: typeof doc.dataset_version === "string" ? doc.dataset_version : null,
    };
  }
  function findEvidence(evidence, key) {
    const list = (evidence && evidence.assets) || [];
    if (key.token) {
      const t = String(key.token).toLowerCase();
      return list.find((a) => a.match && Array.isArray(a.match.tokens) && a.match.tokens.map((x) => String(x).toLowerCase()).includes(t)) || null;
    }
    if (key.slug) {
      return list.find((a) => a.match && Array.isArray(a.match.llama_slugs) && a.match.llama_slugs.includes(key.slug)) || null;
    }
    return null;
  }

  // -------- Feed -------------------------------------------------------------
  const FEED_NAME_RE = /(buidl|ondo|usdy|ousg|backed|hashnote|superstate|franklin|wisdomtree|maple|centrifuge|goldfinch)/;
  /** DeFiLlama /protocols body → RWA rows. Ordering basis: reported TVL desc, unknown TVL last. */
  function normalizeFeed(all) {
    if (!Array.isArray(all)) { const e = new Error("RWA feed answered with a malformed body"); e.reason = "feed_malformed"; throw e; }
    const rows = all
      .filter((p) => p && typeof p === "object")
      .filter((p) => {
        const cat = String(p.category || "").toLowerCase();
        const name = String(p.name || "").toLowerCase();
        return cat.includes("rwa") || cat.includes("treasury") || cat.includes("bond") || FEED_NAME_RE.test(name);
      })
      .map((p) => ({ name: String(p.name || ""), slug: typeof p.slug === "string" ? p.slug : null,
        category: p.category ? String(p.category) : null, tvl: isNum(p.tvl) && p.tvl >= 0 ? p.tvl : null }));
    rows.sort((a, b) => {
      if (a.tvl == null && b.tvl == null) return 0;
      if (a.tvl == null) return 1;
      if (b.tvl == null) return -1;
      return b.tvl - a.tvl;
    });
    return rows.slice(0, 20);
  }

  // -------- Wallet scan -----------------------------------------------------
  /**
   * Reads balanceOf for every tracked token through the EIP-1193 provider.
   * A rejected call is a failure, not "no balance": all rejected → unavailable;
   * some rejected → partial; all answered and none held → observed_zero.
   */
  async function scanWallet(addr, provider, nowIso) {
    const asOf = nowIso || new Date().toISOString();
    if (!addr) return { status: "unavailable", reason: "no_wallet_connected", rows: [], as_of: null, source: null, failed_calls: 0 };
    if (!provider || typeof provider.request !== "function") {
      return { status: "unavailable", reason: "no_provider", rows: [], as_of: null, source: null, failed_calls: 0 };
    }
    const data = "0x70a08231" + String(addr).toLowerCase().replace(/^0x/, "").padStart(64, "0");
    const rows = [];
    let failed = 0, answered = 0;
    for (const [tokenAddr, meta] of Object.entries(RWA_TOKENS)) {
      try {
        const hex = await provider.request({ method: "eth_call", params: [{ to: tokenAddr, data }, "latest"] });
        if (typeof hex !== "string" || !/^0x[0-9a-fA-F]*$/.test(hex)) { failed++; continue; }
        answered++;
        if (hex !== "0x" && !/^0x0*$/.test(hex)) {
          rows.push(Object.assign({ address: tokenAddr }, meta, {
            rawBalance: hex, value_usd: null, status: "unpriced", reason: "no_price", as_of: asOf, source: "wallet:eth_call",
          }));
        }
      } catch (_) { failed++; }
    }
    // coverage: the share of tracked-token reads that answered (#119: partial states its coverage).
    const coverage = Math.round((answered / (answered + failed)) * 1e4) / 1e4;
    const base = { rows, as_of: asOf, source: "wallet:eth_call", failed_calls: failed, coverage };
    if (!answered) return Object.assign(base, { status: "unavailable", reason: "all_calls_failed", rows: [] });
    if (failed) return Object.assign(base, { status: "partial", reason: "some_calls_failed" });
    return Object.assign(base, { status: rows.length ? "observed" : "observed_zero", reason: rows.length ? null : "no_rwa_holdings" });
  }

  // -------- Subject selection ----------------------------------------------
  /**
   * The asset the headline describes: the first held tracked token, else the
   * first feed row (in TVL order) that has an evidence record. Never a default.
   */
  function pickPrimary(scan, rows, evidence) {
    const held = scan && Array.isArray(scan.rows) ? scan.rows : [];
    if (held.length) {
      const h = held[0];
      const record = findEvidence(evidence, { token: h.address });
      const feedRow = record && record.match && Array.isArray(record.match.llama_slugs)
        ? rows.find((r) => r.slug && record.match.llama_slugs.includes(r.slug)) : null;
      return { basis: "held_token", name: h.name, symbol: h.symbol, issuer: h.issuer || null,
        record, tvl: feedRow ? feedRow.tvl : null };
    }
    for (const r of rows) {
      const record = r.slug ? findEvidence(evidence, { slug: r.slug }) : null;
      if (record) return { basis: "evidence_record", name: record.name || r.name, symbol: null,
        issuer: record.issuer || null, record, tvl: r.tvl };
    }
    return null;
  }

  function rowRating(row, evidence, now) {
    const record = row.slug ? findEvidence(evidence, { slug: row.slug }) : null;
    if (!record) return { status: "insufficient", reason: "no_evidence_record", score: null, grade: null };
    return scoreAsset({ record, tvl: row.tvl, now, max_age_days: evidence.max_age_days });
  }

  /** The assetRisk result published to the RWA report (#120). */
  function toReportResult(scored, evidence) {
    if (!scored || scored.status !== "observed") {
      return { status: "insufficient", value: null, as_of: scored ? scored.as_of : null,
        source: "rwa-evidence" + (evidence && evidence.dataset_version ? ":" + evidence.dataset_version : ""),
        model_version: MODEL_VERSION, coverage: scored ? scored.coverage : 0,
        reason: scored ? (scored.reason || "evidence_incomplete") : "no_asset_selected" };
    }
    return { status: "observed", value: scored.score, as_of: scored.as_of,
      source: "rwa-evidence" + (evidence.dataset_version ? ":" + evidence.dataset_version : "") + " + " + FEED_SOURCE,
      model_version: MODEL_VERSION, coverage: scored.coverage, reason: null };
  }
  function toReportHoldings(scan) {
    return { status: scan.status, as_of: scan.as_of, source: scan.source, reason: scan.reason,
      coverage: typeof scan.coverage === "number" ? scan.coverage : null,
      rows: (scan.rows || []).map((r) => ({ asset: r.symbol, issuer: r.issuer || null, value_usd: null,
        chain: r.chain || null, contract: r.address || null, rawBalance: r.rawBalance || null,
        status: "unpriced", reason: "no_price", as_of: r.as_of, source: r.source })) };
  }

  // ---------------- helpers ---------------------------------------------
  function fmtUsd(n) {
    if (n == null || isNaN(n)) return "unavailable";
    if (n >= 1e9) return "$" + (n / 1e9).toFixed(2) + "B";
    if (n >= 1e6) return "$" + (n / 1e6).toFixed(1) + "M";
    if (n >= 1e3) return "$" + (n / 1e3).toFixed(1) + "K";
    return "$" + n.toFixed(2);
  }
  function fmtTime(iso) { return String(iso).replace("T", " ").slice(0, 16) + " UTC"; }
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c])); }
  function gradeColor(score) { if (score == null) return "var(--defi-text-dim)"; return globalThis.DefiRwaGrades.colorOf(score, ["#2bd4a4", "#5b8cff", "#f5b042", "#fc6464"]); }
  const REASON_TEXT = {
    no_evidence: "no evidence record",
    evidence_incomplete: "record lacks a date, source or rating",
    evidence_future_dated: "record is dated in the future",
    review_expired: "review date passed",
    tvl_missing: "TVL not reported",
  };

  // ---------------- data fetch ------------------------------------------
  let cache = null;        // { fetchedAt, rows }
  let evidenceCache = null;
  let chartInstance = null;
  const CACHE_MS = 5 * 60 * 1000;

  async function fetchFeed() {
    if (cache && (Date.now() - cache.fetchedAt) < CACHE_MS) return cache;
    const res = await fetch(FEED_URL);
    if (!res.ok) { const e = new Error("DeFiLlama returned " + res.status); e.reason = "feed_http_" + res.status; throw e; }
    let body;
    try { body = await res.json(); } catch (_) { const e = new Error("DeFiLlama returned a non-JSON body"); e.reason = "feed_malformed"; throw e; }
    cache = { fetchedAt: Date.now(), as_of: new Date().toISOString(), rows: normalizeFeed(body) };
    return cache;
  }
  async function fetchEvidence() {
    if (evidenceCache) return evidenceCache;
    try {
      const res = await fetch(EVIDENCE_URL, { credentials: "omit" });
      if (!res.ok) return { status: "unavailable", reason: "evidence_http_" + res.status, assets: [], max_age_days: 365, dataset_version: null };
      evidenceCache = normEvidence(await res.json());
      return evidenceCache;
    } catch (_) {
      return { status: "unavailable", reason: "evidence_unreachable", assets: [], max_age_days: 365, dataset_version: null };
    }
  }

  // ---------------- rendering -------------------------------------------
  function renderShell(container) {
    container.innerHTML = `
      <div class="defi-card" style="text-align:center;padding:36px 20px">
        <div class="defi-empty" style="border:none;padding:0">Loading RWA market data…</div>
      </div>`;
  }

  function walletHtml(wallet, scan) {
    if (!wallet) return { chip: `<span class="defi-chip">Market view (no wallet)</span>`, body: "" };
    if (scan.status === "unavailable") {
      return { chip: `<span class="defi-chip" data-status="unavailable">Wallet scan unavailable</span>`,
        body: `<div style="margin-top:12px;font-size:12px;color:var(--defi-text-dim)" data-status="unavailable">Could not read this wallet's token balances (${esc(scan.reason)}). Holdings are unknown, not empty.</div>` };
    }
    const chips = scan.rows.length
      ? `<div style="margin-top:12px">
           <div style="font-size:11px;text-transform:uppercase;letter-spacing:.06em;color:var(--defi-text-dim);margin-bottom:8px">Tracked RWA tokens detected in your wallet</div>
           <div style="display:flex;flex-wrap:wrap;gap:6px">
             ${scan.rows.map((a) => `<span class="defi-chip">${esc(a.symbol)} · ${esc(a.issuer)}</span>`).join("")}
           </div>
         </div>` : "";
    if (scan.status === "partial") {
      return { chip: `<span class="defi-chip" data-status="partial">Wallet partly scanned</span>`,
        body: chips + `<div style="margin-top:10px;font-size:12px;color:var(--defi-text-dim)" data-status="partial">${scan.failed_calls} of ${Object.keys(RWA_TOKENS).length} token reads failed; holdings may be incomplete.</div>` };
    }
    if (scan.status === "observed_zero") {
      return { chip: `<span class="defi-chip" style="background:rgba(43,212,164,.12);color:#2bd4a4;border-color:rgba(43,212,164,.3)">Wallet scanned</span>`,
        body: `<div style="margin-top:12px;font-size:12px;color:var(--defi-text-dim)" data-status="observed_zero">No tracked RWA tokens detected in this wallet on Ethereum.</div>` };
    }
    return { chip: `<span class="defi-chip" style="background:rgba(43,212,164,.12);color:#2bd4a4;border-color:rgba(43,212,164,.3)">Wallet scanned</span>`, body: chips };
  }

  function headlineHtml(primary, scored) {
    if (!primary) {
      return `
        <div style="font-size:40px;font-weight:800;line-height:1;color:var(--defi-text-dim);margin-top:18px" data-status="insufficient">Not rated</div>
        <div style="margin-top:12px;font-size:12px;color:var(--defi-text-dim)" data-issuer="unassigned">No asset selected and no issuer assigned. Connect a wallet holding a tracked RWA token, or see the table below for assets with evidence on file.</div>`;
    }
    const who = `<div style="margin-top:10px;font-size:13px">${esc(primary.name)}${primary.issuer ? " · " + esc(primary.issuer) : ""}</div>`;
    if (scored.status !== "observed") {
      return `
        <div style="font-size:40px;font-weight:800;line-height:1;color:var(--defi-text-dim);margin-top:18px" data-status="${esc(scored.status)}">Not rated</div>
        ${who}
        <div style="margin-top:12px;font-size:12px;color:var(--defi-text-dim);text-align:left">Score withheld — missing or unusable evidence:
          <ul style="margin:6px 0 0 16px;padding:0" data-missing>${scored.missing.map((m) => `<li>${esc(m.label)}: ${esc(REASON_TEXT[m.reason] || m.reason)}</li>`).join("")}</ul>
        </div>`;
    }
    const color = gradeColor(scored.score);
    return `
      <div style="font-size:64px;font-weight:800;line-height:1;color:${color};margin-top:18px" data-status="observed">${scored.score}</div>
      <div style="font-size:28px;font-weight:700;margin-top:4px">${scored.grade}</div>
      <div style="display:inline-block;margin-top:14px;padding:6px 14px;border-radius:999px;font-size:13px;font-weight:600;background:${color}22;color:${color}">${scored.tier}</div>
      ${who}
      ${citeHtml(scored)}`;
  }

  // #220: the headline number states its as-of date (the oldest evidence it
  // rests on) and links to the methodology. A date the score does not carry
  // reads "date unavailable", never the time of the page load.
  const METHODOLOGY_URL = "/methodology/";
  function citeHtml(scored) {
    const ok = typeof scored.as_of === "string" && /^\d{4}-\d{2}-\d{2}/.test(scored.as_of) && !isNaN(Date.parse(scored.as_of));
    return `<div style="margin-top:8px;font-size:11px;color:var(--defi-text-dim)" data-citation data-as-of="${ok ? esc(scored.as_of) : ""}">` +
      (ok ? `As of <time datetime="${esc(scored.as_of)}">${esc(scored.as_of.slice(0, 10))}</time>` : "As of: date unavailable") +
      ` · model ${esc(scored.model_version || MODEL_VERSION)} · <a href="${METHODOLOGY_URL}" data-methodology>Methodology</a></div>`;
  }

  function factorsHtml(scored) {
    if (!scored) return `<div class="defi-empty">No asset selected.</div>`;
    return scored.factors.map((f) => {
      const ok = f.status === "observed" || f.status === "observed_zero";
      const pct = f.points != null ? Math.round((f.points / f.max) * 100) : 0;
      const val = f.points != null ? `${f.points}/${f.max}${ok ? "" : " (not counted)"}` : "no evidence";
      const meta = f.as_of ? `as of ${esc(f.as_of)}${f.source ? " · " + esc(f.source) : ""}` : esc(REASON_TEXT[f.reason] || f.reason || "");
      return `
        <div style="margin-bottom:10px" data-factor="${esc(f.key)}" data-status="${esc(f.status)}">
          <div style="display:flex;justify-content:space-between;font-size:12px;color:var(--defi-text-dim);margin-bottom:4px">
            <span>${esc(f.label)}${f.status === "stale" ? " · stale" : ""}</span><span>${val}</span>
          </div>
          <div style="height:6px;background:rgba(148,163,184,.15);border-radius:999px;overflow:hidden">
            <div style="height:100%;width:${ok ? pct : 0}%;background:#5b8cff;border-radius:999px"></div>
          </div>
          <div style="font-size:11px;color:var(--defi-text-dim);margin-top:3px">${meta}</div>
        </div>`;
    }).join("");
  }

  function buildHtml(payload) {
    const { wallet, scan, primary, scored, feed } = payload;
    const w = walletHtml(wallet, scan);
    const known = feed.rows.filter((r) => r.tvl != null);
    const totalTvl = known.reduce((s, r) => s + r.tvl, 0);
    const unknownTvl = feed.rows.length - known.length;
    const marketBody = feed.rows.length
      ? `<div style="height:200px;margin-top:10px"><canvas id="rwa-market-chart"></canvas></div>
         <div style="margin-top:12px;font-size:12px;color:var(--defi-text-dim)">
           Reported RWA TVL across ${known.length} tracked protocols: <strong style="color:var(--defi-text)">${fmtUsd(totalTvl)}</strong>${unknownTvl ? ` · ${unknownTvl} without reported TVL (excluded)` : ""}
         </div>`
      : `<div class="defi-empty" data-status="observed_zero" style="margin-top:12px">No RWA protocols returned.</div>`;
    return `
      <div class="defi-grid" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:18px;margin-bottom:18px">
        <div class="defi-card" style="text-align:center">
          <div class="defi-card__title" style="display:flex;justify-content:space-between;align-items:center">
            <span>RWA Asset Risk Score</span>
            <button id="rwa-refresh-btn" class="defi-btn defi-btn--ghost" type="button" style="font-size:12px;padding:4px 10px">Refresh</button>
          </div>
          ${headlineHtml(primary, scored)}
          <div style="margin-top:18px;display:flex;gap:6px;justify-content:center;flex-wrap:wrap">${w.chip}</div>
          ${w.body}
        </div>

        <div class="defi-card">
          <div class="defi-card__title">Score breakdown</div>
          <div style="margin-top:14px">${factorsHtml(scored)}</div>
          <div style="margin-top:14px;font-size:11px;color:var(--defi-text-dim);line-height:1.5">
            Range 300–850. Each factor is scored only from its own dated, sourced evidence record; a factor without one earns no points,
            and an overall score is shown only when all six are evidenced. The score describes the documented evidence at the dates
            shown — it is not a recommendation or an assessment of suitability. Model ${MODEL_VERSION}.
          </div>
        </div>

        <div class="defi-card">
          <div class="defi-card__title">Top RWA market data <span style="font-weight:400;font-size:11px;color:var(--defi-text-dim)" data-provenance="live_third_party">live read · DeFiLlama${feed.as_of ? " · " + esc(fmtTime(feed.as_of)) : ""}</span></div>
          ${marketBody}
        </div>
      </div>

      <div class="defi-card">
        <div class="defi-card__title">Tokenized RWA protocols · live read from DeFiLlama${feed.as_of ? ", fetched " + esc(fmtTime(feed.as_of)) : ""} · ordered by reported TVL, unknown TVL last</div>
        <div id="rwa-protocols-list" style="margin-top:12px"></div>
      </div>`;
  }

  function protocolsListHtml(rows, evidence, now) {
    if (!rows.length) return `<div class="defi-empty" data-status="observed_zero">No RWA protocols returned.</div>`;
    const td = "padding:10px;border-bottom:1px solid rgba(148,163,184,.08)";
    const th = "padding:8px 10px;border-bottom:1px solid rgba(148,163,184,.15)";
    return `
      <div style="overflow-x:auto">
        <table style="width:100%;border-collapse:collapse;font-size:13px">
          <thead>
            <tr style="text-align:left;color:var(--defi-text-dim);font-size:11px;text-transform:uppercase;letter-spacing:.06em">
              <th style="${th}">Protocol</th><th style="${th}">Category</th>
              <th style="${th};text-align:right">TVL</th><th style="${th};text-align:right">Risk Score</th>
            </tr>
          </thead>
          <tbody>
            ${rows.slice(0, 10).map((p) => {
              const s = rowRating(p, evidence, now);
              const cell = s.status === "observed"
                ? `<span style="color:${gradeColor(s.score)};font-weight:700">${s.score} · ${s.grade}</span>`
                : `<span style="color:var(--defi-text-dim)" data-status="${esc(s.status)}">${s.status === "partial" ? "partial evidence" : "not rated"}</span>`;
              return `
                <tr data-row="${esc(p.slug || p.name)}">
                  <td style="${td};font-weight:600">${esc(p.name)}</td>
                  <td style="${td};color:var(--defi-text-dim)">${esc(p.category || "—")}</td>
                  <td style="${td};text-align:right"${p.tvl == null ? ' data-status="unavailable"' : ""}>${fmtUsd(p.tvl)}</td>
                  <td style="${td};text-align:right">${cell}</td>
                </tr>`;
            }).join("")}
          </tbody>
        </table>
      </div>`;
  }

  function renderMarketChart(rows) {
    const canvas = document.getElementById("rwa-market-chart");
    if (!canvas || typeof Chart === "undefined") return;
    if (chartInstance) { try { chartInstance.destroy(); } catch (_) {} chartInstance = null; }
    const top = rows.filter((r) => r.tvl != null).slice(0, 6);
    chartInstance = new Chart(canvas, {
      type: "bar",
      data: { labels: top.map((p) => p.name), datasets: [{ label: "TVL (USD)", data: top.map((p) => p.tvl), backgroundColor: "#5b8cff", borderRadius: 6 }] },
      options: {
        responsive: true, maintainAspectRatio: false, plugins: { legend: { display: false } },
        scales: {
          x: { ticks: { color: "#94a3b8", font: { size: 10 }, maxRotation: 35, minRotation: 0 }, grid: { display: false } },
          y: { ticks: { color: "#94a3b8", font: { size: 10 }, callback: (v) => fmtUsd(v) }, grid: { color: "rgba(148,163,184,.08)" } },
        },
      },
    });
  }

  function publish(api, state) {
    api.activeIssuer = state.primary ? (state.primary.issuer || null) : null;
    api.walletScan = state.scan;
    api.walletAssets = state.scan.rows;
    api.protocols = state.feed ? state.feed.rows : [];
    api.result = state.scored;
    const report = window.DefiRwaReport;
    if (report && typeof report.publishModule === "function") {
      try { report.publishModule("assetRisk", toReportResult(state.scored, state.evidence)); } catch (_) {}
      if (state.wallet) { try { report.publishHoldings(toReportHoldings(state.scan)); } catch (_) {} }
    }
    try {
      window.dispatchEvent(new CustomEvent("defi:rwa:issuer", {
        detail: { issuer: api.activeIssuer, asset: state.primary, status: state.scored ? state.scored.status : "insufficient",
          wallet: state.wallet, walletAssets: state.scan.rows, walletScan: state.scan, protocols: api.protocols },
      }));
    } catch (_) {}
  }

  // ---------------- public render ---------------------------------------
  let inflight = null;

  async function render(force) {
    const container = document.getElementById("rwa-score-container");
    if (!container) return;
    if (inflight) return inflight;
    if (force) { cache = null; evidenceCache = null; }
    renderShell(container);

    inflight = (async () => {
      const wallet = (window.DefiWallet && window.DefiWallet.address) || window.userWallet || null;
      const provider = (window.DefiWallet && window.DefiWallet.provider) || window.ethereum;
      const [feedR, scan, evidence] = await Promise.all([
        fetchFeed().then((f) => ({ ok: true, f }), (err) => ({ ok: false, err })),
        scanWallet(wallet, provider),
        fetchEvidence(),
      ]);
      try {
        if (!feedR.ok) throw feedR.err;
        const feed = feedR.f;
        const now = Date.now();
        const primary = pickPrimary(scan, feed.rows, evidence);
        const scored = primary
          ? scoreAsset({ record: primary.record, tvl: primary.tvl, tvl_as_of: feed.as_of, now, max_age_days: evidence.max_age_days })
          : null;
        publish(window.DefiRWAScore, { wallet, scan, feed, evidence, primary, scored });

        container.innerHTML = buildHtml({ wallet, scan, primary, scored, feed });
        const refreshBtn = document.getElementById("rwa-refresh-btn");
        if (refreshBtn) refreshBtn.addEventListener("click", () => render(true));
        renderMarketChart(feed.rows);
        const list = document.getElementById("rwa-protocols-list");
        if (list) list.innerHTML = protocolsListHtml(feed.rows, evidence, now);
      } catch (err) {
        console.warn("[rwa-asset-score] render failed:", err);
        publish(window.DefiRWAScore, { wallet, scan, feed: null, evidence, primary: null, scored: null });
        container.innerHTML = `
          <div class="defi-card" style="text-align:center;padding:30px 20px" data-status="unavailable">
            <div style="color:#fca5a5;font-size:14px">Could not load RWA data right now.</div>
            <div style="font-size:12px;color:var(--defi-text-dim);margin-top:8px">${esc(err && err.message || String(err))}</div>
            <button class="defi-btn defi-btn--ghost" type="button" style="margin-top:14px" onclick="window.DefiRWAScore.refresh()">Try again</button>
          </div>`;
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  }

  // ---------------- bootstrap -------------------------------------------
  function init() {
    if (!document.getElementById("rwa-score-container")) return;
    render(false);
    if (window.DefiWallet && typeof window.DefiWallet.on === "function") {
      window.DefiWallet.on("change", () => render(true));
    }
  }

  window.DefiRWAScoreLib = {
    MODEL_VERSION, FACTORS, RATING, RWA_TOKENS,
    scoreAsset, evaluateEvidence, normEvidence, findEvidence, normalizeFeed, scanWallet, pickPrimary,
    rowRating, toReportResult, toReportHoldings, protocolsListHtml, buildHtml,
  };
  window.DefiRWAScore = {
    render: () => render(false),
    refresh: () => render(true),
    activeIssuer: null,   // null until an issuer is assigned from a held token or an evidence record
    walletScan: null,     // { status, rows, as_of, source, reason, failed_calls }
    walletAssets: [],     // walletScan.rows (back-compat)
    protocols: [],
    result: null,
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
