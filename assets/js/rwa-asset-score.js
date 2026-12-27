/* DeFi Scoring – rwa-asset-score.js
 *
 * RWA Asset Risk Score. Pulls the RWA protocol list from DeFiLlama, reads which
 * tracked RWA tokens the visitor's wallet holds, and scores an asset 300–850
 * ONLY from dated evidence records (assets/data/rwa-evidence.json).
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
 *   • With no usable record at all the page says so once, in one block, and
 *     draws no factor card and no score column.
 *
 * Wallet:
 *   • The wallet is the one DefiWallet.pageWallet() names: the signed-in
 *     account's, else a browser wallet connected during this visit. While the
 *     session is being checked the page says that and nothing else.
 *   • Holdings come from GET /api/portfolio, matched by chain and contract. The
 *     browser wallet is asked only when that answer is missing or incomplete.
 *   • A read that failed is never "nothing held", and an unpriced token keeps
 *     no value: it is never counted as 0.
 *
 * Public API:
 *   window.DefiRWAScore.render() / refresh()   refresh reads everything again
 *   window.DefiRWAScore.activeIssuer   string | null
 *   window.DefiRWAScore.walletScan     { status, wallet, rows, as_of, source, reason, failed_calls }
 *   window.DefiRWAScore.walletAssets   walletScan.rows (back-compat)
 *   window.DefiRWAScore.result         the last scored result (or null)
 *   window.DefiRWAScoreLib             pure functions, for tests
 *
 * Publishes module "assetRisk" and the holdings to window.DefiRwaReport when
 * present (#120). Emits `defi:rwa:wallet-scan` as soon as the wallet has been
 * read, and `defi:rwa:issuer` with issuer null when unassigned.
 */
(function () {
  if (window.DefiRWAScore) return;

  const MODEL_VERSION = "rwa-asset-2";
  const EVIDENCE_URL = "/assets/data/rwa-evidence.json";
  const FEED_URL = "https://api.llama.fi/protocols";
  const FEED_SOURCE = "defillama:protocols";
  // Same origin unless a preview points the dashboard's API client elsewhere (dashboard.js).
  const API_BASE = (window.DEFI_API_BASE || "").replace(/\/$/, "");
  const PORTFOLIO_SOURCE = "portfolio-scan";
  const READ_TIMEOUT_MS = 30000;

  // -------- Tracked RWA tokens (lowercase address -> registry entry) -------
  // A curated token registry, keyed by contract address. The issuer here is
  // the one named in the token's own documents; it identifies WHO to look up
  // evidence for, and earns no points by itself.
  const RWA_TOKENS = {
    "0x7712c34205737192402172409a8f7ccef8aa2aec": { symbol: "BUIDL", name: "BlackRock USD Institutional Digital Liquidity", issuer: "BlackRock / Securitize", category: "Tokenized Treasury", chain: "ethereum" },
    "0x1abaea1f7c830bd89acc67ec4af516284b1bc33c": { symbol: "EURC",  name: "Euro Coin",                                       issuer: "Circle",                category: "Stablecoin",         chain: "ethereum" },
    "0x83f20f44975d03b1b09e64809b757c47f942beea": { symbol: "sDAI",  name: "Savings DAI",                                     issuer: "MakerDAO / Sky",        category: "Stablecoin / Yield", chain: "ethereum" /* identity-hygiene: public-contract */ },
    "0x96f6ef951840721adbf46ac996b59e0235cb985c": { symbol: "USDY",  name: "Ondo USDY",                                       issuer: "Ondo Finance",          category: "Tokenized Treasury", chain: "ethereum" },
    "0x1b19c19393e2d034d8ff31ff34c81252fcbbee92": { symbol: "OUSG",  name: "Ondo Short-Term U.S. Government Bond Fund",       issuer: "Ondo Finance",          category: "Tokenized Treasury", chain: "ethereum" /* identity-hygiene: public-contract */ },
    "0x0000206329b97db379d5e1bf586bbdb969c63274": { symbol: "USDA",  name: "Angle USDA",                                      issuer: "Angle Labs",            category: "Stablecoin",         chain: "ethereum" /* identity-hygiene: public-contract */ },
    "0xdb25f211ab05b1c97d595516f45794528a807ad8": { symbol: "EURS",  name: "STASIS EURO",                                     issuer: "STASIS",                category: "Stablecoin",         chain: "ethereum" },
    "0xa3931d71877c0e7a3148cb7eb4463524fec27fbd": { symbol: "sUSDS", name: "Sky Savings USDS",                                issuer: "MakerDAO / Sky",        category: "Stablecoin / Yield", chain: "ethereum" /* identity-hygiene: public-contract */ },
  };
  const TRACKED_COUNT = Object.keys(RWA_TOKENS).length;
  // The only chains a wallet has to be read on to answer for these tokens.
  const TRACKED_CHAINS = Array.from(new Set(Object.values(RWA_TOKENS).map((t) => t.chain)));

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

  /** Assets with at least one dated, sourced factor to show. null: the records could not be read. */
  function usableRecords(evidence, now) {
    if (!evidence || evidence.status === "unavailable") return null;
    return evidence.assets.filter((a) => FACTORS.slice(1).some((d) => {
      const f = evaluateEvidence(d, (a.factors || {})[d.key], now, evidence.max_age_days);
      return f.status === "observed" || f.status === "stale";
    })).length;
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

  // -------- Wallet holdings -------------------------------------------------
  function notRead(reason, source) {
    return { status: "unavailable", reason, rows: [], as_of: null, source: source || null, failed_calls: 0 };
  }

  // The last resort of GET /api/portfolio reads only recently moved tokens
  // (token_list "recent_only"), the others stop at 100 per chain without saying
  // so. In such an answer "not in the list" does not mean "not held".
  const LIST_LIMIT = 100;
  function mayBeCut(chain) {
    const tokens = (chain.tokens || []).filter((t) => t && t.contract !== "native");
    return chain.token_list === "recent_only" || tokens.length >= LIST_LIMIT || (chain.sources || []).includes("etherscan");
  }

  /**
   * The tracked tokens in a GET /api/portfolio answer, matched by chain and
   * contract, never by symbol. A chain whose tokens could not be read is
   * unknown, not empty. A token without a price keeps its amount and no value.
   */
  function holdingsFromPortfolio(body) {
    if (!body || body.success === false || !Array.isArray(body.chains) || !Array.isArray(body.positions)) {
      return notRead("portfolio_malformed", PORTFOLIO_SOURCE);
    }
    const asOf = typeof body.updatedAt === "string" ? body.updatedAt : null;
    const inUsd = body.fiat == null || body.fiat === "USD";
    const unread = [];
    let cut = false;
    TRACKED_CHAINS.forEach((id) => {
      const chain = body.chains.find((c) => c && c.chain === id);
      // A failed read of the chain's own coin says nothing about its tokens.
      if (!chain || (chain.errors || []).some((e) => e && e.source !== "native")) unread.push(chainName(id, chain));
      else if (mayBeCut(chain)) cut = true;
    });
    const rows = [];
    body.positions.forEach((p) => {
      const address = String((p && p.contract) || "").toLowerCase();
      const meta = /^0x[0-9a-f]{40}$/.test(address) ? RWA_TOKENS[address] : null;
      if (!meta || meta.chain !== p.chainId) return;
      const value = inUsd && p.price_status === "priced" && isNum(p.value_usd) && p.value_usd >= 0 ? p.value_usd : null;
      rows.push(Object.assign({ address }, meta, {
        amount: isNum(p.amount) ? p.amount : null, value_usd: value,
        status: value == null ? "unpriced" : value === 0 ? "observed_zero" : "observed",
        reason: value == null ? "no_price" : null, as_of: asOf, source: PORTFOLIO_SOURCE,
      }));
    });
    rows.sort((a, b) => (b.value_usd == null ? -1 : b.value_usd) - (a.value_usd == null ? -1 : a.value_usd));
    const base = { rows, as_of: asOf, source: PORTFOLIO_SOURCE, failed_calls: 0, unread_chains: unread };
    if (unread.length === TRACKED_CHAINS.length && !rows.length) return Object.assign(base, { status: "unavailable", reason: "chains_unread" });
    if (unread.length) {
      return Object.assign(base, { status: "partial", reason: "some_chains_unread",
        coverage: Math.round((1 - unread.length / TRACKED_CHAINS.length) * 1e4) / 1e4 });
    }
    if (cut) return Object.assign(base, { status: "partial", reason: "token_list_cut" });
    return Object.assign(base, { status: rows.length ? "observed" : "observed_zero", reason: rows.length ? null : "no_rwa_holdings" });
  }
  function chainName(id, chain) {
    return chain && chain.chainName ? String(chain.chainName) : id.charAt(0).toUpperCase() + id.slice(1);
  }

  /**
   * Reads balanceOf for every tracked token through the EIP-1193 provider.
   * A rejected call is a failure, not "no balance": all rejected → unavailable;
   * some rejected → partial; all answered and none held → observed_zero.
   */
  async function scanWallet(addr, provider, nowIso) {
    const asOf = nowIso || new Date().toISOString();
    if (!addr) return notRead("no_wallet_connected");
    if (!provider || typeof provider.request !== "function") return notRead("no_provider");
    const data = "0x70a08231" + String(addr).toLowerCase().replace(/^0x/, "").padStart(64, "0");
    const rows = [];
    let failed = 0, answered = 0, noContract = 0;
    for (const [tokenAddr, meta] of Object.entries(RWA_TOKENS)) {
      try {
        const hex = await provider.request({ method: "eth_call", params: [{ to: tokenAddr, data }, "latest"] });
        if (typeof hex !== "string" || !/^0x[0-9a-fA-F]*$/.test(hex)) { failed++; continue; }
        // "0x" comes from a network where this contract does not exist: no balance was read.
        if (hex === "0x") { failed++; noContract++; continue; }
        answered++;
        if (!/^0x0*$/.test(hex)) {
          rows.push(Object.assign({ address: tokenAddr }, meta, {
            rawBalance: hex, value_usd: null, status: "unpriced", reason: "no_price", as_of: asOf, source: "wallet:eth_call",
          }));
        }
      } catch (_) { failed++; }
    }
    // coverage: the share of tracked-token reads that answered (#119: partial states its coverage).
    const coverage = Math.round((answered / (answered + failed)) * 1e4) / 1e4;
    const base = { rows, as_of: asOf, source: "wallet:eth_call", failed_calls: failed, coverage };
    if (!answered) {
      const elsewhere = noContract > 0 && await otherNetwork(provider);
      return Object.assign(base, { status: "unavailable", reason: elsewhere ? "wrong_network" : "all_calls_failed", rows: [] });
    }
    if (failed) return Object.assign(base, { status: "partial", reason: "some_calls_failed" });
    return Object.assign(base, { status: rows.length ? "observed" : "observed_zero", reason: rows.length ? null : "no_rwa_holdings" });
  }
  async function otherNetwork(provider) {
    try {
      const id = parseInt(await provider.request({ method: "eth_chainId" }), 16);
      return id > 0 && id !== 1;
    } catch (_) { return false; }
  }

  /**
   * The browser wallet asks each tracked token directly, so it can settle what
   * the portfolio scan left open. It knows no prices: a value the scan found is kept.
   */
  function completeWith(scan, direct) {
    if (direct.status === "unavailable") {
      // Both failed: say what the reader can act on. Waiting a minute helps, "no answer" does not.
      return scan.status === "unavailable" && (scan.reason !== "rate_limited" || direct.reason === "wrong_network") ? direct : scan;
    }
    const known = scan.rows.map((r) => r.address);
    const rows = scan.rows.concat(direct.rows.filter((r) => !known.includes(r.address)));
    const status = direct.status === "partial" ? "partial" : rows.length ? "observed" : "observed_zero";
    return Object.assign({}, direct, { rows, status, reason: status === "observed" ? null : direct.reason });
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
    if (evidence && evidence.status === "unavailable") {
      return { status: "unavailable", value: null, as_of: null, source: "rwa-evidence", model_version: MODEL_VERSION,
        coverage: 0, reason: evidence.reason };
    }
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
    return { wallet: scan.wallet || null, status: scan.status, as_of: scan.as_of, source: scan.source, reason: scan.reason,
      coverage: typeof scan.coverage === "number" ? scan.coverage : null,
      rows: (scan.rows || []).map((r) => {
        const priced = isNum(r.value_usd);
        return { asset: r.symbol, issuer: r.issuer || null, value_usd: priced ? r.value_usd : null,
          chain: r.chain || null, contract: r.address || null, rawBalance: r.rawBalance || null, amount: isNum(r.amount) ? r.amount : null,
          status: priced ? r.status : "unpriced", reason: priced ? null : "no_price", as_of: r.as_of, source: r.source };
      }) };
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
  // What someone holds is shown to the dollar; the feed's billions are not.
  function fmtValue(n) {
    if (n > 0 && n < 1) return "<$1";
    return n >= 1e6 ? fmtUsd(n) : "$" + Math.round(n).toLocaleString("en-US");
  }
  function fmtAmount(n) {
    return n > 0 && n < 1e-6 ? "<0.000001" : n.toLocaleString("en-US", { maximumFractionDigits: n < 1 ? 6 : 2 });
  }
  function shorten(a) { return String(a).slice(0, 6) + "…" + String(a).slice(-4); }
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c])); }
  function gradeColor(score) { if (score == null) return "var(--defi-text-dim)"; return globalThis.DefiRwaGrades.colorOf(score, ["#2bd4a4", "#5b8cff", "#f5b042", "#fc6464"]); }
  const REASON_TEXT = {
    no_evidence: "no evidence record",
    evidence_incomplete: "record lacks a date, source or rating",
    evidence_future_dated: "record is dated in the future",
    review_expired: "review date passed",
    tvl_missing: "TVL not reported",
  };

  // ---------------- words for the wallet --------------------------------
  const TRY_AGAIN = { label: "Try again", attr: "data-rwa-refresh" };
  function signInHref() {
    const at = window.location;
    return "/account/" + (at ? "?next=" + encodeURIComponent(at.pathname + at.search + at.hash) : "");
  }

  /**
   * What to say when the tracked tokens of a wallet are not known in full, or
   * there are none: options for DefiStatus.block(), with the state in `state`.
   * null when they were read in full and there is at least one. The exposure
   * page uses it too, so one situation has one sentence.
   */
  function walletState(page, scan) {
    const where = TRACKED_CHAINS.map((id) => chainName(id)).join(", ");
    if (page.status === "checking") return { state: "loading", detail: "Checking whether you are signed in." };
    if (page.status === "signed-out") {
      return { state: "signed-out", detail: `Once you are signed in, this page looks for the ${TRACKED_COUNT} tokens it tracks in your wallet.`,
        action: { label: "Sign in", href: signInHref(), primary: true } };
    }
    if (page.status === "none-linked") {
      return { state: "empty", title: "No linked wallet", detail: `Link a wallet to your account to see which of the ${TRACKED_COUNT} tracked tokens it holds.`,
        action: { label: "Link a wallet", attr: "data-link-wallet", primary: true } };
    }
    if (page.status === "unreadable") {
      return { state: "unavailable", title: "Your account", detail: "We could not check your account, so no wallet was read. That does not mean you hold nothing.", action: TRY_AGAIN };
    }
    const who = shorten(page.wallet);
    if (!scan) return { state: "loading", title: who, detail: "Reading the tokens in this wallet." };
    if (scan.status === "partial") {
      const missing = scan.failed_calls ? `${scan.failed_calls} of ${TRACKED_COUNT} token reads failed`
        : scan.unread_chains && scan.unread_chains.length ? (scan.rows.length ? "Some token balances on " : "Token balances on ") + scan.unread_chains.join(", ")
        : "Part of this wallet's token list";
      return { state: "partial", title: who, missing, action: TRY_AGAIN,
        detail: scan.rows.length ? "We could read some tracked tokens, listed on this page. There may be more." : "No tracked token was found in the part we could read. There may be some in the rest." };
    }
    if (scan.status !== "observed" && scan.status !== "observed_zero") {
      const why = {
        rate_limited: "There were too many wallet reads in the last minute. Wait a minute, then try again.",
        wrong_network: "The wallet scan did not answer, and your browser wallet is on another network. Switch it to Ethereum, then try again.",
      }[scan.reason] || "The wallet scan did not answer.";
      return { state: "unavailable", title: who, detail: why + " That does not mean the wallet is empty.",
        missing: "Token balances on " + where, action: TRY_AGAIN };
    }
    if (!scan.rows.length) {
      return { state: "no-holdings", title: "None of the tracked RWA tokens is in this wallet",
        detail: `We looked for ${TRACKED_COUNT} tokens on ${where} in ${who}.` };
    }
    return null;
  }

  // The same block as a sentence to be heard: a title that is only an address
  // or the name of a part of the page says nothing by itself.
  function spoken(said) {
    if (!said) return "";
    return said.state === "no-holdings" || said.state === "empty" ? `${said.title}. ${said.detail}` : said.detail;
  }

  function blockHtml(said) {
    const S = window.DefiStatus;
    if (S && typeof S.block === "function") return S.block(said.state, said);
    return `<div data-state="${esc(said.state)}">${said.title ? `<strong>${esc(said.title)}.</strong> ` : ""}${esc(said.detail)}${said.missing ? ` Missing: ${esc(said.missing)}.` : ""}</div>`;
  }

  // ---------------- data fetch ------------------------------------------
  const CACHE_MS = 5 * 60 * 1000;
  let feedRead = null;       // { at, promise }
  let evidenceRead = null;

  // `reason` is for the console and the report, never for the page.
  function failure(reason, status) { return Object.assign(new Error(reason), { reason, status: status || 0 }); }
  // Our own API is asked the way the other pages ask it, the feed without cookies.
  async function readJson(url, fresh, name, credentials = "omit") {
    const init = { credentials };
    if (fresh) init.cache = "reload";
    if (typeof AbortSignal !== "undefined" && AbortSignal.timeout) init.signal = AbortSignal.timeout(READ_TIMEOUT_MS);
    let res, body;
    try { res = await fetch(url, init); } catch (_) { throw failure(name + "_unreachable"); }
    if (!res.ok) throw failure(name + "_http_" + res.status, res.status);
    try { body = await res.json(); } catch (_) { throw failure(name + "_malformed"); }
    return body;
  }

  function readFeed(fresh) {
    if (!fresh && feedRead && Date.now() - feedRead.at < CACHE_MS) return feedRead.promise;
    const read = { at: Date.now(), promise: readJson(FEED_URL, fresh, "feed").then((body) => ({ rows: normalizeFeed(body), as_of: new Date().toISOString() })) };
    feedRead = read;
    read.promise.catch(() => { if (feedRead === read) feedRead = null; });   // ask again next time
    return read.promise;
  }

  function readEvidence(fresh) {
    if (!fresh && evidenceRead) return evidenceRead;
    const read = readJson(EVIDENCE_URL, fresh, "evidence").then(normEvidence, (err) => {
      if (evidenceRead === read) evidenceRead = null;
      return { status: "unavailable", reason: err.reason, assets: [], max_age_days: 365, dataset_version: null };
    });
    evidenceRead = read;
    read.then((evidence) => {
      const banner = window.DefiRwaProvenance;
      if (banner && typeof banner.setUsableRecords === "function") banner.setUsableRecords("rwa-asset-score", usableRecords(evidence, Date.now()));
    });
    return read;
  }

  // The wallet this page describes. wallet-connect.js knows it; without that
  // script there is no account to ask, only an address another script left.
  function pageWallet() {
    const dw = window.DefiWallet;
    if (dw && typeof dw.pageWallet === "function") return dw.pageWallet();
    const address = (dw && dw.address) || window.userWallet || null;
    return { status: address ? "wallet" : "signed-out", wallet: address, signedIn: false };
  }
  const NO_WALLET = { "signed-out": "no_wallet_connected", "none-linked": "no_linked_wallet", "unreadable": "account_unreadable" };

  async function readHoldings(page, fresh) {
    if (!page.wallet) return Object.assign(notRead(NO_WALLET[page.status]), { wallet: null });
    let scan;
    try {
      scan = holdingsFromPortfolio(await readJson(API_BASE + "/api/portfolio?wallet=" + encodeURIComponent(page.wallet) +
        "&fiat=USD&chains=" + TRACKED_CHAINS.join(","), fresh, "portfolio", "same-origin"));
    } catch (err) {
      scan = notRead(err.status === 429 ? "rate_limited" : err.reason || "portfolio_malformed", PORTFOLIO_SOURCE);
    }
    const provider = (window.DefiWallet && window.DefiWallet.provider) || window.ethereum;
    if (provider && (scan.status === "unavailable" || scan.status === "partial")) {
      const direct = await answerWithin(READ_TIMEOUT_MS, scanWallet(page.wallet, provider));
      if (direct) scan = completeWith(scan, direct);
    }
    if (scan.status === "unavailable" || scan.status === "partial") console.warn("[rwa-asset-score] holdings:", scan.status, scan.reason);
    return Object.assign({}, scan, { wallet: page.wallet });
  }
  // A browser wallet that never answers must not leave the page loading.
  function answerWithin(ms, promise) {
    if (typeof setTimeout !== "function") return promise;
    return Promise.race([promise, new Promise((done) => { setTimeout(() => done(null), ms); })]);
  }

  // ---------------- rendering -------------------------------------------
  const TITLE = "RWA Asset Risk Score";
  const DIM = "font-size:12px;color:var(--defi-text-dim);line-height:1.5";

  function cardTitle(text) { return `<h2 class="defi-card__title" style="margin-top:0">${esc(text)}</h2>`; }
  function titleRow(text, buttonId) {
    return `
          <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;margin-bottom:12px">
            <h2 class="defi-card__title" style="margin:0">${esc(text)}</h2>
            <button id="${esc(buttonId)}" class="defi-btn defi-btn--ghost" type="button" style="min-height:36px;padding:6px 14px" data-rwa-refresh>Refresh</button>
          </div>`;
  }
  const topRow = () => titleRow(TITLE, "rwa-refresh-btn");

  function loadingHtml() {
    return `<div class="defi-card">${blockHtml({ state: "loading", title: TITLE, detail: "Reading your account, your wallet and the market data." })}</div>`;
  }

  /** The first card while no asset can be scored: why, and what is tracked. */
  function noScoresHtml(unread) {
    const said = unread
      ? { state: "unavailable", title: "The research records could not be loaded", action: TRY_AGAIN,
          detail: "An asset is scored only from its records, so no score is shown." }
      : { state: "insufficient", title: "No asset has a dated research record yet",
          detail: "The records for this page are being reviewed. An asset gets a score only when its issuer, NAV, redemption, custody and oracle records all have a review date and a source." };
    return `
        <div class="defi-card" style="margin-bottom:18px" data-part="scores" data-status="${esc(said.state)}">
          ${titleRow("Asset scores", "rwa-refresh-btn")}
          ${blockHtml(said)}
          <h3 id="rwa-tracked-tokens" style="margin:18px 0 8px;font-size:13px;font-weight:600">Tokens tracked on this page (${TRACKED_COUNT})</h3>
          <ul aria-labelledby="rwa-tracked-tokens" data-rwa-tracked style="list-style:none;display:flex;flex-wrap:wrap;gap:8px;margin:0;padding:0">
            ${Object.values(RWA_TOKENS).map((t) => `<li class="defi-chip">${esc(t.symbol)} · ${esc(t.issuer)}</li>`).join("")}
          </ul>
        </div>`;
  }

  function headlineHtml(primary, scored) {
    if (!primary) {
      return `
        <div style="font-size:40px;font-weight:800;line-height:1;color:var(--defi-text-dim);margin-top:18px" data-status="insufficient">Not scored</div>
        <div style="margin-top:12px;${DIM}" data-issuer="unassigned">No asset is selected and no issuer is assumed. A score appears here for a tracked token in your wallet, or for a protocol in the table below that has records on file.</div>`;
    }
    const who = `<div style="margin-top:10px;font-size:13px">${esc(primary.name)}${primary.issuer ? " · " + esc(primary.issuer) : ""}</div>`;
    if (scored.status !== "observed") {
      return `
        <div style="font-size:40px;font-weight:800;line-height:1;color:var(--defi-text-dim);margin-top:18px" data-status="${esc(scored.status)}">Not scored</div>
        ${who}
        <div style="margin-top:12px;font-size:12px;color:var(--defi-text-dim);text-align:left">Score withheld — missing or unusable evidence:
          <ul style="margin:6px 0 0 16px;padding:0" data-missing>${scored.missing.map((m) => `<li>${esc(m.label)}: ${esc(REASON_TEXT[m.reason] || "no usable record")}</li>`).join("")}</ul>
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
      const meta = f.as_of ? `as of <time datetime="${esc(f.as_of)}">${esc(String(f.as_of).slice(0, 10))}</time>${f.source ? " · " + esc(f.source === FEED_SOURCE ? "DeFiLlama" : f.source) : ""}` : esc(REASON_TEXT[f.reason] || "");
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

  function scoreCardsHtml(primary, scored) {
    return `
      <div class="defi-grid" style="grid-template-columns:repeat(auto-fit,minmax(min(100%,280px),1fr));margin-bottom:18px">
        <div class="defi-card" style="min-width:0" data-part="scores">
          ${topRow()}
          <div style="text-align:center">${headlineHtml(primary, scored)}</div>
        </div>
        <div class="defi-card" style="min-width:0">
          ${cardTitle("Score breakdown")}
          <div style="margin-top:14px">${factorsHtml(scored)}</div>
          <div style="margin-top:14px;font-size:11px;color:var(--defi-text-dim);line-height:1.5">
            Range 300–850. Each factor is scored only from its own dated, sourced evidence record; a factor without one earns no points,
            and an overall score is shown only when all six are evidenced. The score describes the documented evidence at the dates
            shown — it is not a recommendation or an assessment of suitability. Model ${MODEL_VERSION}.
          </div>
        </div>
      </div>`;
  }

  function holdingHtml(r) {
    const amount = isNum(r.amount) ? fmtAmount(r.amount) + " " + r.symbol : "";
    const S = window.DefiStatus;
    const right = isNum(r.value_usd) ? `<strong>${esc(fmtValue(r.value_usd))}</strong>`
      : S && typeof S.badge === "function" ? S.badge("unpriced") : "Unpriced";
    return `
            <li data-holding="${esc(r.symbol)}" style="display:flex;justify-content:space-between;align-items:center;gap:12px;padding:10px 0;border-bottom:1px solid rgba(148,163,184,.1)">
              <span style="min-width:0;overflow-wrap:anywhere"><strong>${esc(r.symbol)}</strong> <span style="${DIM}">${esc(r.issuer || "")}</span></span>
              <span style="flex:none;text-align:right">${right}${amount ? `<br><span style="${DIM}">${esc(amount)}</span>` : ""}</span>
            </li>`;
  }

  function walletCardHtml(page, scan) {
    const said = walletState(page, scan);
    const rows = page.wallet && scan ? scan.rows : [];
    return `
        <div class="defi-card" style="min-width:0" data-part="wallet" data-wallet-status="${esc(!page.wallet ? page.status : scan ? scan.status : "loading")}">
          ${cardTitle("Your wallet")}
          ${rows.length ? `
          <p style="margin:0;${DIM}">Tracked tokens in ${esc(shorten(page.wallet))}${scan.as_of ? ", read " + esc(fmtTime(scan.as_of)) : ""}</p>
          <ul style="list-style:none;margin:8px 0 14px;padding:0;font-size:13px">${rows.map(holdingHtml).join("")}</ul>` : ""}
          ${said ? blockHtml(said) : ""}
          ${rows.length ? `<p style="margin:14px 0 0;font-size:13px"><a href="/dashboard/portfolio-rwa-exposure/" style="display:inline-flex;align-items:center;min-height:24px;color:var(--defi-accent)">See your RWA exposure</a></p>` : ""}
        </div>`;
  }

  function marketCardHtml(feed) {
    if (!feed) {
      return `
        <div class="defi-card" style="min-width:0" data-part="market">
          ${cardTitle("Top RWA market data")}
          ${blockHtml({ state: "unavailable", title: "Could not load RWA data", action: TRY_AGAIN,
            detail: "DeFiLlama did not answer, so the protocols and their TVL are missing. The rest of this page does not depend on it." })}
        </div>`;
    }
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
        <div class="defi-card" style="min-width:0" data-part="market">
          <h2 class="defi-card__title" style="margin-top:0">Top RWA market data <span style="font-weight:400;font-size:11px;color:var(--defi-text-dim)" data-provenance="live_third_party">live read · DeFiLlama${feed.as_of ? " · " + esc(fmtTime(feed.as_of)) : ""}</span></h2>
          ${marketBody}
        </div>`;
  }

  /** view: { page, scan (null: not read yet), feed (null: could not be read), usable, primary, scored } */
  function buildHtml(view) {
    const { page, scan, feed, usable, primary, scored } = view;
    return `
      ${!usable ? noScoresHtml(usable === null) : scan ? scoreCardsHtml(primary, scored)
        : `<div class="defi-card" style="margin-bottom:18px" data-part="scores">${blockHtml({ state: "loading", title: TITLE, detail: "Looking for a tracked token in your wallet." })}</div>`}

      <div class="defi-grid" style="grid-template-columns:repeat(auto-fit,minmax(min(100%,320px),1fr));margin-bottom:18px">
        ${walletCardHtml(page, scan)}
        ${marketCardHtml(feed)}
      </div>
      ${feed ? `
      <div class="defi-card">
        ${cardTitle("Tokenized RWA protocols")}
        <p style="margin:0;${DIM}">A live read from DeFiLlama${feed.as_of ? ", fetched " + esc(fmtTime(feed.as_of)) : ""}, ordered by reported TVL, unknown TVL last.</p>
        <div id="rwa-protocols-list" style="margin-top:12px"></div>
      </div>` : ""}`;
  }

  function protocolsListHtml(rows, evidence, now) {
    if (!rows.length) return `<div class="defi-empty" data-status="observed_zero">No RWA protocols returned.</div>`;
    // Without a usable record every cell of the column would say the same.
    const rated = usableRecords(evidence, now) > 0;
    const td = "padding:10px;border-bottom:1px solid rgba(148,163,184,.08)";
    const th = "padding:8px 10px;border-bottom:1px solid rgba(148,163,184,.15)";
    return `
      <div style="overflow-x:auto">
        <table style="width:100%;border-collapse:collapse;font-size:13px">
          <thead>
            <tr style="text-align:left;color:var(--defi-text-dim);font-size:11px;text-transform:uppercase;letter-spacing:.06em">
              <th scope="col" style="${th}">Protocol</th><th scope="col" style="${th}">Category</th>
              <th scope="col" style="${th};text-align:right">TVL</th>${rated ? `<th scope="col" style="${th};text-align:right">Risk Score</th>` : ""}
            </tr>
          </thead>
          <tbody>
            ${rows.slice(0, 10).map((p) => {
              const s = rowRating(p, evidence, now);
              const cell = s.status === "observed"
                ? `<span style="color:${gradeColor(s.score)};font-weight:700">${s.score} · ${s.grade}</span>`
                : `<span style="color:var(--defi-text-dim)" data-status="${esc(s.status)}">${s.status === "partial" ? "partial evidence" : "not scored"}</span>`;
              return `
                <tr data-row="${esc(p.slug || p.name)}">
                  <td style="${td};font-weight:600">${esc(p.name)}</td>
                  <td style="${td};color:var(--defi-text-dim)">${esc(p.category || "—")}</td>
                  <td style="${td};text-align:right"${p.tvl == null ? ' data-status="unavailable"' : ""}>${fmtUsd(p.tvl)}</td>${rated ? `
                  <td style="${td};text-align:right">${cell}</td>` : ""}
                </tr>`;
            }).join("")}
          </tbody>
        </table>
      </div>`;
  }

  function renderMarketChart(feed) {
    if (!window.DefiCharts) return;  // the figures above still stand without the chart helper
    const known = feed.rows.filter((r) => r.tvl != null);
    const top = known.slice(0, 6);
    window.DefiCharts.series(document.getElementById("rwa-market-chart"), {
      entry: "ranking", form: "bar", title: "Largest RWA protocols by TVL", unit: "TVL, USD",
      period: "one reading", source: "DeFiLlama", asOf: feed.as_of, pointLabel: "Protocol", format: fmtUsd,
      labels: top.map((p) => p.name), series: [{ label: "TVL", data: top.map((p) => p.tvl) }],
      note: "Top " + top.length + " of " + known.length + " protocols with a reported TVL.",
      empty: "No protocol reported a TVL.",
    });
  }

  function send(type, detail) {
    try { window.dispatchEvent(new CustomEvent(type, { detail })); } catch (_) {}
  }

  function publish(api, state) {
    api.activeIssuer = state.primary ? (state.primary.issuer || null) : null;
    api.protocols = state.feed ? state.feed.rows : [];
    api.result = state.scored;
    const report = window.DefiRwaReport;
    if (report && typeof report.publishModule === "function") {
      try { report.publishModule("assetRisk", Object.assign({ wallet: state.page.wallet }, toReportResult(state.scored, state.evidence))); } catch (_) {}
    }
    send("defi:rwa:issuer", { issuer: api.activeIssuer, asset: state.primary, status: state.scored ? state.scored.status : "insufficient",
      wallet: state.page.wallet, walletAssets: state.scan.rows, walletScan: state.scan, protocols: api.protocols });
  }

  // ---------------- public render ---------------------------------------
  const SESSION_TIMEOUT_MS = 10000;   // as long as wallet-connect.js waits for the first check
  const box = () => document.getElementById("rwa-score-container");
  // The runs for one wallet, one after another: { page, wanted, fresh, promise }. `wanted`
  // is "again" or "fresh": asked for while a run was on its way.
  let current = null;
  let view = null;      // what the page shows, null while it loads; `view.scan` is null while the wallet is read

  function setBusy(container, on) {
    if (typeof container.setAttribute === "function") container.setAttribute("aria-busy", String(on));
  }
  function showLoading(container) {
    view = null;
    container.innerHTML = loadingHtml();
    setBusy(container, true);
  }

  /**
   * mode "again" draws anew, "fresh" also reads everything again. Asked for
   * during a run, it follows that run, which may already have read what changed
   * since. Another wallet does not wait for the answers about the one before it.
   */
  function render(mode) {
    if (!box()) return Promise.resolve();
    const page = pageWallet();
    if (current && sameWallet(page, current.page)) {
      if (mode && current.wanted !== "fresh") current.wanted = mode;
      return current.promise;
    }
    const fresh = current && (current.fresh || current.wanted === "fresh");
    const mine = current = { page, wanted: fresh ? "fresh" : mode || "again", fresh: false };
    mine.promise = (async () => {
      try {
        while (mine.wanted && mine === current) {
          mine.fresh = mine.wanted === "fresh";
          mine.wanted = null;
          await run(box(), mine);
        }
      } finally { if (mine === current) current = null; }
      if (current) await current.promise;
    })();
    return mine.promise;
  }

  async function run(container, mine) {
    const fresh = mine.fresh;
    if (view) setBusy(container, true);
    if (fresh && pageWallet().status === "unreadable" && window.DefiAuth) {
      // The page says so when it still fails, or does not answer.
      await answerWithin(SESSION_TIMEOUT_MS, window.DefiAuth.refresh().catch(() => {}));
      if (mine !== current) return;
    }
    const page = mine.page = pageWallet();
    if (!view) showLoading(container);
    else if (!sameWallet(page, view.page)) draw(container, Object.assign({}, view, { page, scan: null, primary: null, scored: null }), fresh);
    const feedRequest = readFeed(fresh), evidenceRequest = readEvidence(fresh);
    const api = window.DefiRWAScore;
    let scan = null;
    // While the session is checked neither "no wallet" nor "yours" is known, so nothing is reported.
    const holdings = page.status === "checking" ? null : readHoldings(page, fresh).then((read) => {
      scan = read;
      if (mine !== current || !sameWallet(page, pageWallet())) return;
      api.walletScan = scan;
      api.walletAssets = scan.rows;
      // The report need not wait for the market data either.
      if (page.wallet && window.DefiRwaReport) { try { window.DefiRwaReport.publishHoldings(toReportHoldings(scan)); } catch (_) {} }
      send("defi:rwa:wallet-scan", { wallet: page.wallet, scan });
    });
    const [feed, evidence] = await Promise.all([
      feedRequest.catch((err) => { console.warn("[rwa-asset-score] market data not read:", err.reason || err); return null; }),
      evidenceRequest,
    ]);
    if (mine !== current) return;
    const usable = usableRecords(evidence, Date.now());
    // The market does not depend on the wallet, and reading that can take half a minute.
    if (!scan && !(view && view.scan)) draw(container, { page, scan: null, feed, evidence, usable, primary: null, scored: null }, fresh);
    if (!holdings) return;
    await holdings;
    if (mine !== current) return;
    if (!sameWallet(page, pageWallet())) { mine.wanted = mine.wanted || "again"; return; }
    const primary = pickPrimary(scan, feed ? feed.rows : [], evidence);
    const scored = primary
      ? scoreAsset({ record: primary.record, tvl: primary.tvl, tvl_as_of: feed ? feed.as_of : null, now: Date.now(), max_age_days: evidence.max_age_days })
      : null;
    const next = { page, scan, feed, evidence, usable, primary, scored };
    publish(api, next);
    draw(container, next, fresh);
  }

  function draw(container, next, fresh) {
    // Only the wallet's part is new: the rest stays, with the chart and the reader's place in it.
    const same = view && !fresh && !next.usable && view.usable === next.usable && view.feed === next.feed;
    const card = same && container.querySelector && container.querySelector('[data-part="wallet"]');
    view = next;
    try {
      if (card) card.outerHTML = walletCardHtml(next.page, next.scan);
      else {
        container.innerHTML = buildHtml(next);
        const list = document.getElementById("rwa-protocols-list");
        if (next.feed && list) list.innerHTML = protocolsListHtml(next.feed.rows, next.evidence, Date.now());
        if (next.feed) renderMarketChart(next.feed);
      }
    } catch (err) {
      console.warn("[rwa-asset-score] render failed:", err);
      container.innerHTML = `<div class="defi-card" data-part="scores">${topRow()}${blockHtml({ state: "error",
        detail: "This page could not be drawn. The fault is ours. Nothing in your wallet or account was changed." })}</div>`;
    }
    setBusy(container, false);
  }
  function sameWallet(a, b) {
    return a.status === b.status && String(a.wallet).toLowerCase() === String(b.wallet).toLowerCase();
  }

  // What is heard after a refresh. "Refreshed" is only said of what was read.
  function refreshedText() {
    if (!view || !view.scan) return "";
    const { page, scan, feed } = view;
    const said = walletState(page, scan), failed = Boolean(said && said.state === "unavailable");
    return [feed ? (failed ? "Market data refreshed." : "Page refreshed.")
      : failed ? "The market data could not be loaded." : "Page refreshed, but the market data could not be loaded.",
      page.wallet && scan.rows.length ? `Tracked tokens found in your wallet: ${scan.rows.length}.` : "",
      page.status === "signed-out" ? "" : spoken(said)].filter(Boolean).join(" ");
  }

  // ---------------- refresh by hand -------------------------------------
  /**
   * Refresh and Try again in `container`, and Scan in the account bar. The new
   * answer replaces the button that was pressed, so the reader is kept in the
   * part of the page (data-part) it was in, and hears `said()` once it is there.
   * Also used by portfolio-rwa-exposure.js.
   */
  function bindRefresh(container, refresh, said) {
    let busy = false;
    async function again(pressed) {
      if (busy) return;
      busy = true;
      const part = pressed && pressed.closest("[data-part]");
      const label = pressed || (container.querySelector && container.querySelector("[data-rwa-refresh]"));
      if (label) { label.setAttribute("aria-disabled", "true"); label.textContent = "Refreshing…"; }
      try { await refresh(); } finally { busy = false; }
      const here = document.activeElement;
      if (part && (!here || here === document.body)) {
        const now = container.querySelector(`[data-part="${part.getAttribute("data-part")}"]`);
        const next = now && (now.querySelector("[data-rwa-refresh]") || now.querySelector("h2"));
        if (next && next.tagName === "H2") next.tabIndex = -1;
        if (next) next.focus();
      }
      const S = window.DefiStatus, text = said();
      if (text && S && document.body) S.announce(document.body, text);
    }
    container.addEventListener("click", (e) => {
      const pressed = e.target && e.target.closest ? e.target.closest("[data-rwa-refresh]") : null;
      if (pressed) again(pressed);
    });
    // The same module also runs unseen on pages that only need its result.
    document.addEventListener("defi:scan", () => { if (container.offsetParent !== null) again(null); });
  }

  // ---------------- bootstrap -------------------------------------------
  function init() {
    const container = box();
    if (!container) return;
    bindRefresh(container, () => render("fresh"), refreshedText);
    const dw = window.DefiWallet;
    if (dw && typeof dw.onPageWallet === "function") { dw.onPageWallet(() => render("again")); return; }
    render("again");
    if (dw && typeof dw.on === "function") dw.on("change", () => render("again"));
  }

  window.DefiRWAScoreLib = {
    MODEL_VERSION, FACTORS, RATING, RWA_TOKENS,
    scoreAsset, evaluateEvidence, normEvidence, findEvidence, usableRecords, normalizeFeed, holdingsFromPortfolio, scanWallet,
    completeWith, pickPrimary, rowRating, toReportResult, toReportHoldings, protocolsListHtml, buildHtml,
    // shared with portfolio-rwa-exposure.js
    pageWallet, walletState, spoken, blockHtml, titleRow, bindRefresh, fmtValue, fmtAmount, shorten, TRACKED_COUNT,
  };
  window.DefiRWAScore = {
    render: () => render(),
    refresh: () => render("fresh"),
    activeIssuer: null,   // null until an issuer is assigned from a held token or an evidence record
    walletScan: null,     // { status, wallet, rows, as_of, source, reason, failed_calls }
    walletAssets: [],     // walletScan.rows (back-compat)
    protocols: [],
    result: null,
  };

  // The session and wallet scripts of the page come after this one, so the
  // wallet is read when they are all there. Until then the page says it loads,
  // and what does not depend on the wallet is already on its way.
  if (document.readyState === "complete") {
    init();
  } else {
    if (box()) {
      showLoading(box());
      readEvidence();
      readFeed();
    }
    document.addEventListener("DOMContentLoaded", init);
  }
})();
