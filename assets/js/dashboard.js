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

  // Which pillars a read belongs to. A pillar's `real: false` does not say why
  // it is neutral: the engine scores a failed read and an empty one the same
  // way. The answer names the reads nobody answered ({input, chain, source}) in
  // `inputs_failed` and `inputs_unread`. An entry this table does not know
  // counts against every pillar, because "no activity found" is only true when
  // nothing stood in the way of looking.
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
    const pct = (pl) => (pl && pl.value != null) ? Math.max(0, Math.min(100, Math.round(pl.value))) : null;
    const mk = (key, name, short) => {
      const pl = p[key];
      const real = pl ? pl.real !== false : false;
      // Zero votes and a wallet with no transactions are readings (`real` stays
      // true), so for governance and account age a neutral value always means
      // the read failed, also when no entry names it.
      const failed = !real && (!pl || !!pl.excluded || outage || key === "governance" || key === "account_age" || unread.has(key));
      // The engine words an unread pillar like an empty one ("No ... positions
      // found"), so its sentence is only passed on when it is a finding. Its
      // "neutral score" ending repeats the note every reader prints before it.
      let detail = failed || !pl ? "" : String(pl.rationale || pl.finding || "");
      if (!real) detail = detail.replace(/ \u2014 neutral score\.$/, ".");
      return {
        name,
        short: short || name,
        value: pct(pl),
        weight: pl && pl.weight != null ? Math.round(pl.weight * 100) : 0,
        real,
        failed,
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
    const coverage = typeof data.coverage === "number"
      ? data.coverage
      : factors.reduce(function (sum, f) { return sum + (f.real ? f.weight : 0); }, 0) / 100;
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
    // Name what is neutral rather than only showing a percentage — "72% live
    // data" doesn't tell anyone which part of their score is not a reading, or
    // whether that is about the wallet or about a source that did not answer.
    if (data.scored !== false && inactive.length) {
      notes.push("No activity found: " + window.DefiBands.nameList(inactive) + ". Held at a neutral 50 and not counted as live data.");
    }
    if (data.scored !== false && unreadable.length) {
      notes.push("Could not be read: " + window.DefiBands.nameList(unreadable) + ". Estimated at a neutral 50 and not counted as live data.");
    }
    return {
      wallet,
      scored: data.scored !== false,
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
    apiBase: API_BASE,
    isMock: false,

    async getScore(wallet) {
      // Primary path: the multi-chain 5-pillar engine. GET /api/wallet-score
      // composes the T3 portfolio scan + T4 DeFi positions (Aave V3, Compound
      // V3, Uni V3 across every Tier-1 chain) + Snapshot governance +
      // Ethereum first-tx age — the full service surface, not the Eth-only
      // legacy model. It is also the only endpoint honest enough to say
      // "unscored" for a wallet with no on-chain footprint instead of
      // inventing a number.
      let refusal = null;
      try {
        const res = await requestScore(wallet);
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

    // The public score of any address, for a reader who may have no session
    // (assets/js/score-lookup.js). The same route as getScore(), but every way
    // of not getting a score keeps its own state, because each one needs its
    // own next step. Only what that view may show is returned: the engine's
    // sentences are left out, they quote balances, positions and health
    // factors. `fresh` skips the copy the browser may keep for two minutes, so
    // asking again really asks again.
    async getPublicScore(address, { fresh = false, signal } = {}) {
      let res, data = null;
      try {
        res = await requestScore(address, { cache: fresh ? "reload" : "default", signal });
        if (res.ok) data = await res.json();
      } catch (e) {
        if (signal && signal.aborted) return { state: "aborted" };
        console.warn("wallet-score call failed:", e.message);
        return { state: "unavailable" };
      }
      if (!data || !data.success) {
        console.warn("wallet-score HTTP " + res.status);
        return { state: { 403: "refused", 429: "rate_limited" }[res.status] || "unavailable" };
      }
      if (data.current_score_hold) return { state: "paused", explanation: pausedText(data.current_score_hold) };
      const score = mapWalletScore(address, data);
      return {
        state: score.scored && Number.isFinite(score.score) ? "scored" : "unscored",
        score: score.score,
        coverage: score.coverage,
        reason: score.reason,
        model: score.model,
        updated_at: data.timestamp || null, // never the time of this visit
        factors: score.factors.map(({ name, short, value, weight, real, failed }) => ({ name, short, value, weight, real, failed })),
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
