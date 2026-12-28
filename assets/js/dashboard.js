/* DeFi Scoring – shared dashboard JS
 * Wallet connect (EIP-1193) + DefiAPI client backed by REAL on-chain reads
 * via window.DefiOnchain. No fabricated values.
 *
 * API base: "" is the SAME ORIGIN (the Worker serves this site and /api/*), not
 * "no backend": never test API_BASE for truth, or every read skips the Worker.
 * window.DEFI_API_BASE points at another origin (wrangler dev, a preview).
 */
(function () {
  const DEFAULT_API_BASE = "";
  const API_BASE = (window.DEFI_API_BASE || DEFAULT_API_BASE).replace(/\/$/, "");
  const STORAGE_KEY = "defi.wallet";

  const state = { wallet: localStorage.getItem(STORAGE_KEY) || null };
  let snapshotCache = { wallet: null, data: null, ts: 0 };

  function shorten(addr) { return !addr ? "" : addr.slice(0, 6) + "…" + addr.slice(-4); }

  function setWallet(addr) {
    state.wallet = addr;
    if (addr) localStorage.setItem(STORAGE_KEY, addr);
    else localStorage.removeItem(STORAGE_KEY);
    snapshotCache = { wallet: null, data: null, ts: 0 };
    window.userWallet = addr;
    renderWalletUI();
    document.dispatchEvent(new CustomEvent("defi:wallet-changed", { detail: { wallet: addr } }));
  }

  function renderWalletUI() {
    if (window.DefiAuth) return; // The shared account bar owns the session controls.
    const status = document.getElementById("defi-wallet-status");
    const connectBtn = document.getElementById("defi-connect-btn");
    const scanBtn = document.getElementById("defi-scan-btn");
    if (!status || !connectBtn) return;
    if (state.wallet) {
      status.textContent = shorten(state.wallet);
      status.classList.remove("defi-wallet-status--disconnected");
      status.classList.add("defi-wallet-status--connected");
      connectBtn.textContent = "Disconnect";
      if (scanBtn) scanBtn.hidden = false;
    } else {
      status.textContent = "Not connected";
      status.classList.add("defi-wallet-status--disconnected");
      status.classList.remove("defi-wallet-status--connected");
      connectBtn.textContent = "Connect Wallet";
      if (scanBtn) scanBtn.hidden = true;
    }
  }

  async function connect() {
    // Prefer the EIP-6963 picker modal (RainbowKit-style multi-wallet UX).
    if (window.DefiWalletModal && window.DefiWallet) {
      const addr = await window.DefiWalletModal.open();
      if (addr) setWallet(addr);
      return;
    }
    // Fallback: legacy single-wallet path.
    if (!window.ethereum) {
      alert("No EVM wallet detected. Install MetaMask, Rabby, or another EIP-1193 wallet.");
      return;
    }
    try {
      const accounts = await window.ethereum.request({ method: "eth_requestAccounts" });
      if (accounts && accounts[0]) setWallet(accounts[0]);
    } catch (err) { console.warn("Wallet connect rejected", err); }
  }
  function disconnect() { setWallet(null); }

  function bind() {
    const connectBtn = document.getElementById("defi-connect-btn");
    const scanBtn = document.getElementById("defi-scan-btn");
    if (connectBtn && !window.DefiAuth) connectBtn.addEventListener("click", () => state.wallet ? disconnect() : connect());
    if (scanBtn) scanBtn.addEventListener("click", () => {
      if (!state.wallet) return;
      snapshotCache = { wallet: null, data: null, ts: 0 };
      document.dispatchEvent(new CustomEvent("defi:scan", { detail: { wallet: state.wallet } }));
    });
    if (!window.DefiAuth && window.ethereum && window.ethereum.on) {
      window.ethereum.on("accountsChanged", (accs) => setWallet(accs && accs[0] ? accs[0] : null));
    }
  }

  /* ---------- API client ---------- */
  async function apiGet(path) {
    const res = await fetch(API_BASE + path, { headers: { "Accept": "application/json" } });
    if (!res.ok) {
      const error = new Error("API " + res.status);
      error.status = res.status;
      throw error;
    }
    return res.json();
  }

  async function getSnapshot(wallet) {
    const fresh = snapshotCache.wallet === wallet && Date.now() - snapshotCache.ts < 60_000;
    if (fresh) return snapshotCache.data;
    if (!window.DefiOnchain) throw new Error("DefiOnchain not loaded");
    const data = await window.DefiOnchain.getWalletSnapshot(wallet);
    snapshotCache = { wallet, data, ts: Date.now() };
    return data;
  }

  // The 300–850 → label mapping lives in assets/js/score-bands.js, the browser
  // copy of BANDS in worker/lib/score.js; test/facts.mjs compares the two.
  //
  // Kept as a named function, and still exported on DefiState below, because
  // several dashboard-*.js files call DefiState.bandFor and none of them
  // should have to care where the table moved to.
  function bandFor(score) {
    return window.DefiBands.labelFor(score);
  }

  // Which pillars a read belongs to. `real: false` does not say whether a read
  // failed or found nothing; `inputs_failed` and `inputs_unread` name the reads
  // that got no answer. An entry this table does not know counts against every
  // pillar: "no activity found" is only true when nothing stood in the way.
  function pillarsOf(row) {
    const input = row && row.input;
    const source = String((row && row.source) || "");
    if (input === "portfolio" || input === "pricing") return ["portfolio_health"];
    if (input === "governance" || input === "account_age") return [input];
    if (input === "defi") {
      if (source.startsWith("uniswap-v3-lp")) return ["liquidity_provision"];
      if (["aave-v3", "spark", "compound-v3", "morpho-blue"].some((name) => source.startsWith(name))) return ["loan_reliability"];
      return ["loan_reliability", "liquidity_provision"]; // "scan": the whole chain
    }
    return ["loan_reliability", "portfolio_health", "liquidity_provision", "governance", "account_age"];
  }

  // The same reads in words, for the line beside the score: "Aave V3 and Spark
  // loans on Base, token prices and Snapshot votes". `others` are pillars that
  // were not read although no entry names them.
  const CHAIN_NAMES = { ethereum: "Ethereum", optimism: "Optimism", arbitrum: "Arbitrum One", base: "Base", polygon: "Polygon", bnb: "BNB Chain",
    avalanche: "Avalanche", gnosis: "Gnosis", linea: "Linea", scroll: "Scroll", zksync: "zkSync Era" };
  const LENDERS = { "aave-v3": "Aave V3", spark: "Spark", "compound-v3": "Compound V3", "morpho-blue": "Morpho Blue" };
  const INPUTS = { portfolio: "token balances", pricing: "token prices", governance: "Snapshot votes", account_age: "the first transaction" };
  function missingText(rows, others) {
    const list = (names) => window.DefiBands.nameList(names.map((name) => ({ name })));
    const reads = new Map(); // what → { lender, chains }
    rows.forEach((row) => {
      const source = String((row && row.source) || "").split(":")[0], input = row && row.input;
      const lender = input === "defi" && LENDERS[source];
      const what = lender || (input === "defi" ? (source === "uniswap-v3-lp" ? "Uniswap V3 positions" : "loans and Uniswap V3 positions") : INPUTS[input] || "one of our sources");
      if (!reads.has(what)) reads.set(what, { lender: !!lender, chains: new Set() });
      if (row && row.chain) reads.get(what).chains.add(CHAIN_NAMES[row.chain] || row.chain);
    });
    const parts = [], loans = new Map(); // lenders with the same chains share one part
    reads.forEach((read, what) => {
      const where = read.chains.size ? " on " + list([...read.chains]) : "";
      if (!read.lender) { parts.push(what + where); return; }
      if (!loans.has(where)) loans.set(where, []);
      loans.get(where).push(what);
    });
    const lent = [...loans].map(([where, names]) => list(names) + " loans" + where);
    const all = lent.concat(parts, others);
    // A part that is a list itself needs a clearer break than a comma.
    return all.some((part) => / and |, /.test(part)) && all.length > 1 ? all.slice(0, -1).join("; ") + "; and " + all[all.length - 1] : all.length < 2 ? all.join("") : list(all);
  }

  // Map the /api/wallet-score payload (5 pillars, weights 35/25/15/10/15)
  // into the factor shape every dashboard renderer consumes. Carries the
  // `scored:false` state through untouched so the UI can render an honest
  // "no history yet" instead of a number.
  function mapWalletScore(wallet, data) {
    const p = data.pillars || {};
    const unanswered = [].concat(data.inputs_failed || [], data.inputs_unread || []);
    const unread = new Set(unanswered.flatMap(pillarsOf)), unnamed = [];
    // The engine's own verdict that no source answered covers every pillar.
    const outage = data.scored === false && data.reason === "data_unavailable";
    // A borrower whose cover could not be read has no health factor. The engine
    // counts that pillar as read, at the same 50 a failed read gets. It is not a reading.
    const loans = p.loan_reliability;
    const unassessed = !!loans && loans.real !== false && loans.value === 50 && loans.lowestHealthFactor === null;
    const pct = (pl) => (pl && pl.value != null) ? Math.max(0, Math.min(100, Math.round(pl.value))) : null;
    const mk = (key, name, short) => {
      const pl = p[key];
      const held = unassessed && pl === loans;
      const real = pl ? pl.real !== false && !held : false;
      // For governance and account age nothing found is a reading too (`real`
      // stays true), so there a neutral value means a failed read, named or not.
      const failed = !real && (!pl || held || !!pl.excluded || outage || key === "governance" || key === "account_age" || unread.has(key));
      if (failed && !unread.has(key)) unnamed.push(short || name);
      // The engine words an unread pillar like an empty one, so its sentence is only
      // passed on as a finding (an age that names its unread chains is one), and
      // without its "neutral score" ending, which repeats our note.
      const named = key === "account_age" && pl && (pl.chainsUnread || []).length;
      let detail = (failed && !held && !named) || !pl ? "" : String(pl.rationale || pl.finding || "");
      if (!real) detail = detail.replace(/ \u2014 neutral score\.$/, ".");
      return {
        name,
        short: short || name,
        value: pct(pl),
        weight: pl && pl.weight != null ? Math.round(pl.weight * 100) : 0,
        real,
        failed,
        partly: real && unread.has(key), // a reading, but not every source answered
        detail,
      };
    };
    // The parenthetical names the sources the worker reads for the pillar.
    // The phrase before " (" is the key into score-breakdown.js's
    // EXPLAIN_TEMPLATES: any other text makes the modal fall back to generic copy.
    const factors = [
      mk("loan_reliability",    "Loan reliability (Aave V3, Spark, Compound V3, Morpho Blue)", "loan reliability"),
      mk("portfolio_health",    "Portfolio health (size + diversification)",                   "portfolio health"),
      mk("liquidity_provision", "Liquidity provision (Uniswap V3 LP, valued in USD)",          "liquidity provision"),
      mk("governance",          "Governance (Snapshot)",                                       "governance"),
      mk("account_age",         "Account age (oldest first tx across scored chains)",          "account age"),
    ];
    // How much of the score rests on observed data. The worker sends this,
    // but derive it from the factor weights when it's absent so an older
    // worker (or the legacy endpoint) still gets an honest badge instead of
    // silently claiming full coverage.
    const coverage = typeof data.coverage === "number" && !unassessed
      ? data.coverage
      : factors.reduce(function (sum, f) { return sum + (f.real ? f.weight : 0); }, 0) / 100;
    // An age counted without all of its chains is a lower bound. "retry": a later scan may read them.
    // At the top of the scale an older transaction would change nothing.
    const age = factors[4];
    const notRead = (p.account_age && p.account_age.chainsUnread) || [];
    if (age.real && age.value < 100 && notRead.length) {
      age.bound = notRead.some(function (u) { return u.reason === "read_failed"; }) ? "retry" : "fixed";
    }
    const inactive = factors.filter(function (f) { return !f.real && !f.failed; });
    const unreadable = factors.filter(function (f) { return f.failed; });
    // Keep the adjustments as {name, delta, reason} rows: the ledger shows each
    // step from the weighted pillar score to the final number.
    const adjustments = (Array.isArray(data.adjustments) ? data.adjustments : [])
      .map(function (a) {
        if (typeof a === "string") return { name: a, delta: null, reason: a };
        return { name: a.name || "", delta: typeof a.delta === "number" ? a.delta : null, reason: a.reason || "" };
      });
    const notes = [];
    if (adjustments.length) {
      notes.push("Adjustments: " + adjustments.map(function (a) {
        return (a.delta == null ? "" : (a.delta > 0 ? "+" : "") + a.delta + " ") + (a.reason || a.name);
      }).join("; "));
    }
    if (data.scored === false && data.explanation) notes.push(data.explanation);
    // Name what is neutral and why: "72% live data" doesn't tell anyone which
    // part of their score is not a reading.
    if (data.scored !== false && inactive.length) {
      notes.push("No activity found: " + window.DefiBands.nameList(inactive) + ". Held at a neutral 50 and not counted as live data.");
    }
    if (data.scored !== false && unreadable.length) {
      notes.push("Could not be read: " + window.DefiBands.nameList(unreadable) + ". Estimated at a neutral 50 and not counted as live data.");
    }
    const partly = factors.filter(function (f) { return f.partly; });
    if (data.scored !== false && partly.length) {
      notes.push("Partly read: " + window.DefiBands.nameList(partly) + ". Some sources did not answer, so the real value can differ.");
    }
    return {
      wallet,
      scored: data.scored !== false,
      // The share card shows the stored score. An incomplete one is not stored.
      saved: !(data.scan_scope && data.scan_scope.persisted === false),
      incomplete: !!(data.inputs_failed || []).length,
      missing: missingText(unanswered, unnamed),
      score: data.score,
      band: data.scored === false ? window.DefiBands.UNKNOWN.label : bandFor(data.score),
      coverage: coverage,
      reason: data.reason || null,
      explanation: data.explanation || null,
      preliminary: false,
      // A score is only comparable to another from the same model version, so
      // the version travels with the score rather than being dropped here.
      model: data.model || null,
      raw_h_s: typeof data.raw_h_s === "number" ? data.raw_h_s : null,
      adjustments,
      updated_at: data.timestamp || new Date().toISOString(),
      factors,
      history: [],
      notice: notes.join(" • "),
    };
  }

  // How long to wait, in words, from a Retry-After in seconds.
  function waitText(header) {
    const s = Number(header);
    if (!(s > 0)) return "a few minutes";
    const minutes = Math.ceil(s / 60);
    return s < 60 ? Math.ceil(s) + " seconds" : minutes === 1 ? "one minute" : minutes < 60 ? minutes + " minutes" : "an hour or more";
  }

  function requestScore(address, options) {
    return fetch(API_BASE + "/api/wallet-score?wallet=" + encodeURIComponent(address),
      { headers: { "Accept": "application/json" }, ...options });
  }

  // #820: a price feed this score needs has stopped, so there is no current
  // score to show. Not zero, not empty and not the wallet's fault.
  function pausedText(hold) {
    const at = new Date(hold.last_verified_at || NaN);
    return "Current scores are paused because a price feed has stopped. " +
      (isNaN(at.getTime()) ? "When it was last verified is not recorded." : "It was last verified " + at.toUTCString() + ".");
  }
  function heldScore(wallet, hold) {
    const explanation = pausedText(hold) + " Your score history is unaffected.";
    return {
      wallet, scored: false, unavailable: true, score: null, band: "Paused", reason: "score_paused",
      explanation, preliminary: false, model: null, updated_at: null, factors: [], history: [], notice: explanation,
    };
  }

  window.DefiAPI = {
    requestScore, mapWalletScore, pausedText, // for score-lookup.js
    apiBase: API_BASE,
    isMock: false,

    // `fresh`: somebody asked for a new scan, so the copy the browser keeps for
    // two minutes is not an answer.
    async getScore(wallet, fresh) {
      // Primary path: the multi-chain 5-pillar engine. It says "unscored" for a
      // wallet with no on-chain footprint instead of inventing a number.
      let refusal = null, wait = null;
      try {
        const res = await requestScore(wallet, fresh ? { cache: "reload" } : undefined);
        if (res.ok) {
          const data = await res.json();
          if (data && data.success) return data.current_score_hold ? heldScore(wallet, data.current_score_hold) : mapWalletScore(wallet, data);
        } else {
          if (res.status === 401 || res.status === 403) refusal = res.status;
          if (res.status === 429) wait = waitText(res.headers.get("Retry-After"));
          console.warn("wallet-score HTTP " + res.status);
        }
      } catch (e) {
        console.warn("wallet-score call failed:", e.message);
      }
      // #173: /api/health-score runs the same engine as /api/wallet-score, so
      // calling it after that failed would only repeat the failure.
      // S21 (owner decision 2026-12-18): no client-side score either. The
      // browser used to compute an unregistered composite here and show it on
      // the wallet scale. When the scoring service does not answer, the score
      // is unavailable — not zero, not empty, and not a different model.
      const explanation = refusal === 401 ? "Sign in again to see your score. Nothing was deleted."
        : refusal === 403 ? "You do not have access to this score."
        : wait ? "Too many scores were asked for in a short time, so this one was not computed. Wait " + wait + ", then try again. Nothing is wrong with your wallet."
        : "Your score could not be read: our service did not answer. " +
          "This is not an empty wallet. Try again in a few minutes.";
      return {
        wallet,
        scored: false,
        unavailable: true,
        score: null,
        band: "Unavailable",
        reason: refusal === 401 ? "session_ended" : refusal === 403 ? "access_denied" : wait ? "rate_limited" : "sources_unavailable",
        explanation,
        preliminary: false,
        model: null,
        updated_at: new Date().toISOString(),
        factors: [],
        history: [],
        notice: explanation,
      };
    },

    async getPortfolio(wallet) {
      try {
        // P5 — pass the user's fiat preference so CoinGecko quotes in the
        // requested currency directly (no client-side FX conversion). The
        // worker accepts any 3-letter ISO code CoinGecko supports.
        let fiat = "USD";
        try { fiat = (localStorage.getItem("defi.fiat") || "USD").toUpperCase(); } catch (_e) {}
        if (!/^[A-Z]{3}$/.test(fiat)) fiat = "USD";
        // Cache-buster on the click of the rescan button — simplest way to
        // bypass the 30s `cache-control: max-age=30` edge cache without
        // touching the worker.
        const cb = "&_t=" + Date.now();
        const real = await apiGet("/api/portfolio?wallet=" + encodeURIComponent(wallet) +
                                  "&fiat=" + encodeURIComponent(fiat) + cb);
        if (real) return real;
      } catch (e) {
        // An authorization refusal is not an upstream outage. Do not bypass
        // it with a browser-side RPC snapshot (or a previously cached one).
        if (e.status === 401 || e.status === 403) throw e;
        console.warn("remote portfolio unavailable, using on-chain native balances:", e.message);
      }
      const snap = await getSnapshot(wallet).catch((e) => {
        if (e.status === 401 || e.status === 403) throw e;
        console.warn("balances not read in the browser either:", e.message);
        return { partial: true, positions: [], chains: [] };
      });
      // Every read failed: there is no total, and no "no balance found" (#138).
      const unread = !!snap.partial && snap.positions.length === 0;
      return {
        wallet,
        // #73: the snapshot path is dollar-denominated; say so, or the
        // dashboards would format these numbers in the preferred currency.
        fiat: "USD",
        total_value_usd: snap.total_native_value_usd,
        positions: snap.positions, // native balances only — real numbers
        chains: snap.chains,
        partial: !!snap.partial,
        // Not the full read: fewer chains and tokens, and no DeFi positions.
        reduced: !unread,
        ...(unread ? { unavailable: true, total_value_usd: null } : {}),
        notice: unread
          ? "Your balances could not be read just now. This is not an empty wallet."
          : snap.positions.length === 0
          ? "Your balances could not be read in full just now. We found no ETH or POL on Ethereum, Arbitrum or Polygon, but other tokens and chains were not read."
          : "Your balances could not be read in full just now, so these figures can be too low: some tokens and chains, and all DeFi positions, are missing. Try again in a few minutes.",
      };
    },

    // How many alerts fired in the last 7 days, for every wallet of the account:
    // { fired, more } or { plan: "free" } or { unavailable, reason, notice }.
    async getAlerts() {
      const DAYS = 7, LIMIT = 200; // the most one answer holds
      let refusal = null;
      try {
        const session = window.DefiAuth && await window.DefiAuth.init();
        if (session && session.isSignedIn && session.tier === "free") return { plan: "free" };
        const { deliveries } = await apiGet("/api/alerts/deliveries?limit=" + LIMIT);
        const since = Date.now() - DAYS * 86400000;
        const recent = deliveries.filter((d) => d.fired_at >= since).sort((a, b) => a.fired_at - b.fired_at);
        // One alert to two channels is two deliveries, a moment apart. The same
        // rule cannot fire again before the next check, five minutes later.
        const last = {};
        let fired = 0;
        recent.forEach((d) => {
          if (!(d.fired_at - last[d.rule_id] < 4 * 60000)) { fired++; last[d.rule_id] = d.fired_at; }
        });
        return { fired, more: recent.length === LIMIT };
      } catch (e) {
        if (e.status === 401 || e.status === 403) refusal = e.status;
        console.warn("alert deliveries not read:", e.message);
      }
      return {
        // No answer is not "no alerts" (#138). Readers must check this before counting.
        unavailable: true,
        ...(refusal ? { reason: refusal === 401 ? "session_ended" : "access_denied" } : {}),
      };
    },
  };

  // Shared so the home and score dashboards phrase and colour coverage the
  // same way. Returns null when there is nothing honest to say — an unknown
  // coverage must not render as "0% live data".
  function coverageLabel(coverage) {
    if (typeof coverage !== "number" || !isFinite(coverage)) return null;
    const pct = Math.round(Math.max(0, Math.min(1, coverage)) * 100);
    return {
      pct: pct,
      text: "Score based on " + pct + "% live data",
      // Amber is a warning, so it is reserved for genuinely thin coverage;
      // anything above the threshold is informational and stays dimmed.
      color: pct < 60 ? "#facc15" : "var(--defi-text-dim, #8b8b99)",
      low: pct < 60,
    };
  }

  window.DefiState = {
    get wallet() { return state.wallet; },
    setWallet,           // exposed so wallet-picker.js can switch the active wallet
    shorten,
    bandFor,
    coverageLabel,
  };
  window.userWallet = state.wallet;
  document.dispatchEvent(new CustomEvent("defi:state-ready")); // wallet-picker.js

  document.addEventListener("DOMContentLoaded", () => { bind(); renderWalletUI(); });
})();

// The menu drawer below 720px.
(function () {
  var sidebar = document.getElementById('defi-sidebar');
  // The menu button of the phone header, or More in the bottom bar where
  // that replaces it. Focus goes back to the one that was pressed.
  var openBtns = sidebar ? document.querySelectorAll('[data-defi-sidebar-open]') : [];
  var opener = openBtns[0];
  if (!opener) return;
  var body = document.body;
  var closeEls = document.querySelectorAll('[data-defi-sidebar-close]');
  // The open drawer covers the page with a backdrop, so the keyboard has
  // to follow it: focus moves in on open, Tab cycles inside it, and closing
  // returns focus to the menu button. Otherwise focus stayed on the hidden
  // hamburger and Tab walked through the page behind the backdrop.
  var FOCUSABLE = 'a[href], button:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';
  // The drawer only exists below the 720px breakpoint (dashboard.css).
  // Above it the sidebar is the static desktop nav, so neither the open
  // state nor the Tab trap may outlive a resize or rotation across it.
  var drawerMq = window.matchMedia('(max-width: 720px)');
  function tabbables() {
    return Array.prototype.filter.call(sidebar.querySelectorAll(FOCUSABLE), function (el) {
      // Links in a closed group still have a box in Chromium, so a box alone
      // does not say that Tab stops there.
      return el.checkVisibility ? el.checkVisibility() : el.getClientRects().length > 0;
    });
  }
  function setExpanded(on) {
    openBtns.forEach(function (b) { b.setAttribute('aria-expanded', String(on)); });
  }
  function open(e) {
    opener = e.currentTarget;
    body.classList.add('defi-sidebar-open');
    setExpanded(true);
    var first = sidebar.querySelector('.defi-sidebar__close') || tabbables()[0];
    if (first) first.focus();
  }
  function close(restoreFocus) {
    var wasOpen = body.classList.contains('defi-sidebar-open');
    body.classList.remove('defi-sidebar-open');
    setExpanded(false);
    if (wasOpen && restoreFocus) opener.focus();
  }
  openBtns.forEach(function (b) { b.addEventListener('click', open); });
  function onLayoutChange() {
    // Focus stays where it is: the sidebar is visible in the wide layout.
    if (!drawerMq.matches) close(false);
  }
  if (drawerMq.addEventListener) drawerMq.addEventListener('change', onLayoutChange);
  else if (drawerMq.addListener) drawerMq.addListener(onLayoutChange);
  closeEls.forEach(function (el) { el.addEventListener('click', function () { close(true); }); });
  // A nav link is about to navigate away; there is nothing to return to.
  sidebar.querySelectorAll('a').forEach(function (a) { a.addEventListener('click', function () { close(false); }); });
  document.addEventListener('keydown', function (e) {
    if (!body.classList.contains('defi-sidebar-open') || !drawerMq.matches) return;
    if (e.key === 'Escape') { close(true); return; }
    if (e.key !== 'Tab') return;
    var items = tabbables();
    if (!items.length) return;
    var first = items[0], last = items[items.length - 1];
    var active = document.activeElement;
    if (items.indexOf(active) === -1) {
      e.preventDefault(); (e.shiftKey ? last : first).focus();
    } else if (e.shiftKey && active === first) {
      e.preventDefault(); last.focus();
    } else if (!e.shiftKey && active === last) {
      e.preventDefault(); first.focus();
    }
  });
})();

// The sticky top bar takes one or two rows, depending on the page, the plan
// and the width, and can grow when the session loads. Measured here so that
// dashboard.css can keep focused controls clear of it.
(function () {
  var bar = window.ResizeObserver && document.querySelector('.defi-topbar');
  if (!bar) return;
  new ResizeObserver(function () {
    document.documentElement.style.setProperty('--defi-topbar-h', bar.offsetHeight + 'px');
  }).observe(bar, { box: 'border-box' });
})();

// Icons. This file is deferred, so the page is never "loading" here: paint once
// the icon library, also deferred, has run, and again when everything has loaded.
(function () {
  function paint() { if (window.lucide && lucide.createIcons) lucide.createIcons(); }
  document.addEventListener("DOMContentLoaded", paint);
  window.addEventListener("load", paint);
})();
