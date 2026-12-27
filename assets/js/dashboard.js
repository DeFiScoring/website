/* DeFi Scoring – shared dashboard JS
 * Wallet connect (EIP-1193) + DefiAPI client backed by REAL on-chain reads
 * via window.DefiOnchain. No fabricated values.
 *
 * API base: the Worker serves this site AND its /api/* routes from one origin
 * (wrangler.jsonc — assets.directory + run_worker_first), so the default ""
 * is the SAME ORIGIN, not "no backend". A relative /api/... reaches the
 * worker; dashboard-watchlist.js and quota-widget.js have always relied on
 * that. Setting window.DEFI_API_BASE points the client at a different origin
 * instead (local wrangler dev, a preview deployment).
 *
 * This distinction is load-bearing. Guards of the form `if (API_BASE)` read
 * the default "" as "no backend configured" and silently routed every score,
 * portfolio and alert read to the client-side fallback — so the dashboard
 * rendered DefiOnchain.preliminaryScore()'s six-factor approximation instead
 * of the worker's five-pillar model, and coverage, per-pillar rationales and
 * the adjustments ledger never reached the UI at all. Do not reintroduce a
 * truthiness check on API_BASE.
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
      if (scanBtn) scanBtn.disabled = false;
    } else {
      status.textContent = "Not connected";
      status.classList.add("defi-wallet-status--disconnected");
      status.classList.remove("defi-wallet-status--connected");
      connectBtn.textContent = "Connect Wallet";
      if (scanBtn) scanBtn.disabled = true;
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
  // mirror of worker/lib/score.js's BANDS. It used to be copied inline here
  // and drifted: this bandFor read 750/670/580 while the backend and the badge
  // read 720/660/580, so one wallet could show "Excellent" here and "Good" on
  // its own badge. There is still no bundler to import across the
  // server/browser boundary, so the copy is structural — what is new is that
  // test/facts.mjs loads both halves and fails the build if they disagree
  // about any score from 300 to 850.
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

  // Map the /api/wallet-score payload (5 pillars, weights 35/25/15/10/15)
  // into the factor shape every dashboard renderer consumes. Carries the
  // `scored:false` state through untouched so the UI can render an honest
  // "no history yet" instead of a number.
  function mapWalletScore(wallet, data) {
    const p = data.pillars || {};
    const unread = new Set([].concat(data.inputs_failed || [], data.inputs_unread || []).flatMap(pillarsOf));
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
      // The engine words an unread pillar like an empty one, so its sentence is
      // only passed on as a finding. An age that names its unread chains is one. Its "neutral score" ending repeats our note.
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
    // The parenthetical names the pillar's live sources, so it has to track
    // what the worker actually reads: loan reliability gained Spark and Morpho
    // Blue, account age went multichain in 2026.09, and liquidity provision
    // moved from counting positions to valuing them in 2026.10.
    //
    // The leading phrase before " (" is also the lookup key into
    // score-breakdown.js's EXPLAIN_TEMPLATES — keep it exactly equal to a
    // template key or the factor modal falls back to generic copy.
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
    // Keep the adjustments as structured {name, delta, reason} rows. They used
    // to be flattened into the notice string here, which meant the ledger — the
    // step from the weighted pillar score to the final number, including the
    // −150 liquidation penalty — could never be rendered as anything but prose.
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
      // Primary path: the multi-chain 5-pillar engine. GET /api/wallet-score
      // composes the T3 portfolio scan + T4 DeFi positions (Aave V3, Compound
      // V3, Uni V3 across every Tier-1 chain) + Snapshot governance +
      // Ethereum first-tx age — the full service surface, not the Eth-only
      // legacy model. It is also the only endpoint honest enough to say
      // "unscored" for a wallet with no on-chain footprint instead of
      // inventing a number.
      let refusal = null;
      try {
        const res = await requestScore(wallet, fresh ? { cache: "reload" } : undefined);
        if (res.ok) {
          const data = await res.json();
          if (data && data.success) return data.current_score_hold ? heldScore(wallet, data.current_score_hold) : mapWalletScore(wallet, data);
        } else {
          if (res.status === 401 || res.status === 403) refusal = res.status;
          console.warn("wallet-score HTTP " + res.status);
        }
      } catch (e) {
        console.warn("wallet-score call failed:", e.message);
      }
      // #173: there is no second server fallback any more. POST
      // /api/health-score used to answer here with a different, gate-less
      // model under the same label; it now runs the same engine as
      // /api/wallet-score, so calling it after that failed would only repeat
      // the failure.
      // S21 (owner decision 2026-12-18): no client-side score either. The
      // browser used to compute an unregistered composite here and show it on
      // the wallet scale. When the scoring service does not answer, the score
      // is unavailable — not zero, not empty, and not a different model.
      const explanation = refusal === 401 ? "Sign in again to see your score. Nothing was deleted."
        : refusal === 403 ? "You do not have access to this score."
        : "The score could not be computed: the scoring service did not answer. " +
          "This is not an empty wallet — retry in a few minutes.";
      return {
        wallet,
        scored: false,
        unavailable: true,
        score: null,
        band: "Unavailable",
        reason: refusal === 401 ? "session_ended" : refusal === 403 ? "access_denied" : "sources_unavailable",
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
      const snap = await getSnapshot(wallet);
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
        ...(unread ? { unavailable: true, total_value_usd: null } : {}),
        notice: unread
          ? "Your balances could not be read just now. This is not an empty wallet."
          : snap.positions.length === 0
          ? "No native ETH/MATIC balance found on Ethereum, Arbitrum, or Polygon."
          : "Showing native-token balances only. ERC-20 tokens and DeFi protocol positions require a data-provider integration.",
      };
    },

    async getAlerts(wallet) {
      let refusal = null;
      try {
        const real = await apiGet("/api/alerts?wallet=" + encodeURIComponent(wallet));
        if (real) return real;
      } catch (e) {
        if (e.status === 401 || e.status === 403) refusal = e.status;
        console.warn("remote alerts unavailable:", e.message);
      }
      return {
        wallet,
        items: [],
        // The alerts backend did not answer: the empty list is a placeholder,
        // not "no alerts" (#138). Readers must check this before counting.
        unavailable: true,
        ...(refusal ? { reason: refusal === 401 ? "session_ended" : "access_denied" } : {}),
        notice: refusal === 401 ? "Sign in again to see your alerts. Nothing was deleted."
          : refusal === 403 ? "You do not have access to these alerts."
          : "Alert history requires the alerts backend (not yet connected). Configure rules below to be notified once it is live.",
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
  var body = document.body;
  var openBtn = document.querySelector('[data-defi-sidebar-open]');
  var closeEls = document.querySelectorAll('[data-defi-sidebar-close]');
  var sidebar = document.getElementById('defi-sidebar');
  if (!openBtn || !sidebar) return;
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
      return el.getClientRects().length > 0;
    });
  }
  function open() {
    body.classList.add('defi-sidebar-open');
    openBtn.setAttribute('aria-expanded', 'true');
    var first = sidebar.querySelector('.defi-sidebar__close') || tabbables()[0];
    if (first) first.focus();
  }
  function close(restoreFocus) {
    var wasOpen = body.classList.contains('defi-sidebar-open');
    body.classList.remove('defi-sidebar-open');
    openBtn.setAttribute('aria-expanded', 'false');
    if (wasOpen && restoreFocus) openBtn.focus();
  }
  openBtn.addEventListener('click', open);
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

// The sticky top bar is anything from 78 to 270px tall, depending on the page,
// the plan and the width, and grows when the session loads. Measured here so
// that dashboard.css can keep focused controls clear of it.
(function () {
  var bar = document.querySelector('.defi-topbar');
  if (!bar || !window.ResizeObserver) return;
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
