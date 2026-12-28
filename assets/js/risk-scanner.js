/* DeFi Scoring – risk-scanner.js
 *
 * Drives the #defi-scanner card and the address field under it, both in
 * _includes/wallet-check.html.
 * Flow:
 *   1. Take the wallet of the page (DefiWallet.onPageWallet) or the address
 *      entered in the field.
 *   2. POST { wallet } to <WORKER_URL>/api/exposure.
 *   3. Render exposures: protocol, chain, score, band. The Worker flags the
 *      ones with a low score.
 *
 * Worker URL is taken from window.DEFI_RISK_WORKER_URL (set in the layout).
 */
(function () {
  if (window.__defiScannerInit) return;
  window.__defiScannerInit = true;

  const STYLE_ID = "defi-scanner-style";
  const CSS = `
    .defi-scanner{margin-bottom:18px}
    .defi-scanner:focus-visible{outline:2px solid var(--defi-accent);outline-offset:4px}
    .defi-scanner p{margin:0 0 10px;font-size:14px;line-height:1.5}
    .defi-scanner__wallet{overflow-wrap:anywhere}
    .defi-scanner__when,.defi-scanner .defi-scanner__scope{color:var(--defi-text-dim);font-size:13px}
    .defi-scanner .defi-scanner__scope{margin:14px 0 0}
    .defi-scanner__notice,.defi-scanner__verdict{padding:12px 16px;border:1px solid;border-radius:10px;margin-bottom:12px;font-size:14px;font-weight:600;line-height:1.5}
    .defi-scanner__notice,.defi-scanner__verdict--warn{color:var(--defi-bad)}
    .defi-scanner__verdict--safe{color:var(--defi-good)}
    .defi-scanner__verdict--info{color:var(--defi-text)}
    .defi-scanner__verdict[hidden],.defi-scanner__notice[hidden]{display:none}
    .defi-scanner__actions{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px}
    .defi-scanner__actions:not(:has(> :not([hidden]))){display:none}
    .defi-scanner__actions .defi-btn{min-height:44px}
    .defi-scanner__row--high{box-shadow:inset 3px 0 var(--defi-bad)}
    .defi-scanner .defi-cards-box td:last-child{text-align:left}
    .defi-scanner__small{display:block;margin-top:2px;color:var(--defi-text-dim);font-size:12px}
    .defi-scanner__proto{font-weight:600}
    .defi-scanner__proto .defi-scanner__small{font-weight:400}
    .defi-scanner__score{font-variant-numeric:tabular-nums;font-weight:700}
  `;

  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const s = document.createElement("style");
    s.id = STYLE_ID;
    s.textContent = CSS;
    document.head.appendChild(s);
  }

  const CHAIN_NAMES = { 1: "Ethereum", 42161: "Arbitrum", 137: "Polygon" };

  function $(id) { return document.getElementById(id); }

  function setNotice(msg) {
    const el = $("defi-scanner-notice");
    el.hidden = !msg;
    el.textContent = msg || "";
  }

  function setVerdict(kind, text) {
    const el = $("defi-scanner-verdict");
    if (!kind) { el.hidden = true; el.innerHTML = ""; return; }
    el.hidden = false;
    el.className = "defi-scanner__verdict defi-scanner__verdict--" + kind;
    el.innerHTML = '<span>' + escapeHtml(text) + '</span>';
  }

  // Why a protocol has no score (#124). An unknown code gets the general line.
  const REASONS = {
    coverage_below_minimum: "Too little data to score",
    protocol_not_found: "Not found at the data source",
  };
  const reasonText = (e) => REASONS[e.reason] || (e.status === "insufficient" ? "Not enough data to score" : "Data unavailable");

  const list = (names) => names.length < 2 ? names.join("") : names.slice(0, -1).join(", ") + " and " + names[names.length - 1];

  // The verdict says "all" only when every chain answered and every row has a score.
  function verdictFor(data) {
    const rows = data.exposures || [];
    const failed = Object.keys((data.summary && data.summary.chain_errors) || {});
    const ids = Object.keys(CHAIN_NAMES);
    const read = list(ids.filter((id) => !failed.includes(id)).map((id) => CHAIN_NAMES[id]));
    const missing = list(failed.map((id) => CHAIN_NAMES[id] || "chain " + id));
    if (data.status === "unavailable" || ids.every((id) => failed.includes(id))) {
      return ["info", "We couldn't read this wallet's transactions, so nothing was checked. Try again in a few minutes."];
    }
    const limited = list(((data.summary && data.summary.limited_chains) || []).map((id) => CHAIN_NAMES[id] || "chain " + id));
    const gap = (failed.length ? " " + missing + " could not be read, so this result is incomplete." : "") +
      (limited ? " On " + limited + " we checked only the latest " + data.summary.history_limit + " transactions and token transfers. Older ones were not checked." : "");
    const high = rows.filter((e) => e.high_risk === true).length;
    const unscored = rows.filter((e) => typeof e.score !== "number").length;
    const noScore = unscored ? " " + unscored + " of " + rows.length + " could not be scored." : "";
    if (high) return ["warn", high + " of " + rows.length + " catalogued protocols score below 60. Review them first." + noScore + gap];
    if (!rows.length) {
      return ["info", "No interactions with catalogued protocols detected on " + read + "." + gap +
        " If you use protocols not in our catalog, they won't appear here yet."];
    }
    if (unscored === rows.length) return ["info", "We found " + rows.length + " catalogued protocol" + (rows.length === 1 ? "" : "s") + " but could not score " + (rows.length === 1 ? "it" : "any of them") + "." + gap];
    if (unscored || gap) return ["info", "The protocols we could score are at 60 or above." + noScore + gap];
    return ["safe", rows.length === 1 ? "The one catalogued protocol we found scores 60 or above." : "All " + rows.length + " catalogued protocols we found score 60 or above."];
  }

  // The chips of dashboard.css, by the band the Worker sends. The words are the
  // band names of /methodology/.
  const BANDS = {
    green: ["Green band", "defi-chip--risk-low"],
    yellow: ["Yellow band", "defi-chip--risk-medium"],
    red: ["Red band", "defi-chip--risk-high"],
    unknown: ["Not scored", "defi-chip--muted"],
  };

  function renderRows(exposures) {
    const wrap = $("defi-scanner-rows");
    wrap.innerHTML = "";
    exposures.forEach((e) => {
      const row = document.createElement("tr");
      row.setAttribute("role", "row");
      // #523: band and high_risk come from /api/exposure (worker/lib/protocol-score.js
      // band() and the Worker's exposure flag); the browser types no cut-off.
      row.className = e.high_risk === true ? "defi-scanner__row--high" : "";
      const band = typeof e.score === "number" && BANDS[e.band] ? e.band : "unknown";
      row.innerHTML =
        '<td role="cell" data-label="Protocol" class="defi-scanner__proto">' + escapeHtml(e.name || e.slug) +
          '<span class="defi-scanner__small">' + escapeHtml(e.category || "No category") + '</span></td>' +
        '<td role="cell" data-label="Chain">' + escapeHtml(CHAIN_NAMES[e.chain_id] || ("Chain " + e.chain_id)) + '</td>' +
        '<td role="cell" data-label="Safety score" class="defi-scanner__score">' + (typeof e.score === "number" ? e.score + " / 100" : "—") + '</td>' +
        '<td role="cell" data-label="Status"><span class="defi-chip ' + BANDS[band][1] + '">' + BANDS[band][0] + '</span>' +
          (e.high_risk === true ? '<span class="defi-scanner__small">Flagged: below 60</span>' : "") +
          (band === "unknown" ? '<span class="defi-scanner__small">' + escapeHtml(reasonText(e)) + '</span>' : "") + '</td>';
      wrap.appendChild(row);
    });
    $("defi-scanner-results").hidden = !exposures.length;
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  /* ---------- the scan ---------- */

  const chains = () => list(Object.values(CHAIN_NAMES));
  let page = { status: "checking", wallet: null, signedIn: false }; // DefiWallet.pageWallet()
  let entered = null;   // the address from the field, while its result is shown
  let running = null;   // the address being scanned
  let turn = 0;         // an answer to an earlier scan is dropped
  let last = null;      // { wallet, at } of the result on the page

  const shown = () => entered || page.wallet;

  function sayWhen(note) {
    const el = $("defi-scanner-when");
    el.hidden = !last;
    if (!last) return;
    const min = Math.floor((Date.now() - last.at) / 60000);
    el.textContent = "Last scanned " + (min < 1 ? "just now" : min < 60 ? min + " min ago" : "on " + new Date(last.at).toLocaleString()) + "." + (note ? " " + note : "");
  }

  function clearResult() {
    last = null;
    setVerdict(null);
    sayWhen();
    $("defi-scanner-results").hidden = true;
  }

  // Why there is no result, in words. The code goes to the console.
  function whyNot(error, status) {
    console.warn("[scanner] scan failed:", error);
    if (error instanceof TypeError) return "No answer from DeFi Scoring. Check your connection, then press Rescan.";
    if (status === 429) return "Too many scans in a short time. Wait a minute, then press Rescan.";
    return "The scan did not finish because of a problem on our side. Press Rescan in a few minutes.";
  }

  async function scan(wallet, again) {
    const base = (window.DEFI_RISK_WORKER_URL ?? "").replace(/\/$/, "");
    if (running === wallet) return;
    const mine = ++turn;
    running = wallet;
    if (!last || last.wallet !== wallet) clearResult();
    setNotice(null);
    $("defi-scanner-wallet").textContent = "Scanning " + wallet + " on " + chains() + "…";
    let status = 0;
    try {
      const res = await fetch(base + "/api/exposure", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ wallet }),
      });
      status = res.status;
      const data = await res.json().catch(() => ({}));
      if (mine !== turn) return;
      if (!data.success) throw new Error(data.error || "HTTP " + status);
      setVerdict(...verdictFor(data));
      renderRows(data.exposures || []);
      const at = Date.parse(data.timestamp);
      // Nothing was read, so there is no scan to date.
      last = data.status === "unavailable" || !at ? null : { wallet, at };
      // The Worker answers from the last complete scan for ten minutes.
      sayWhen(again && data.cached ? "A result is kept for 10 minutes, so a new scan can run after " +
        new Date(at + 600000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) + "." : "");
      $("defi-scanner-wallet").textContent = "Wallet " + wallet;
    } catch (e) {
      if (mine !== turn) return;
      $("defi-scanner-wallet").textContent = "Wallet " + wallet;
      sayWhen();
      setNotice(whyNot(e, status) + (last ? " The result below is from the scan before." : " There is no result to show."));
    }
    running = null;
  }

  /* ---------- which wallet, and which buttons ---------- */

  const NO_WALLET = {
    checking: "Looking for your wallet…",
    "signed-out": "Connect a wallet to scan it, or enter any address below.",
    "none-linked": "No wallet is linked to your account. Link one in the bar at the top, or enter any address below.",
    unreadable: "Your wallet could not be read. Reload the page to try again, or enter any address below.",
  };

  function update() {
    const wallet = shown();
    // The bar at the top has a Rescan button for the wallet of an account.
    const inBar = page.signedIn && page.status === "wallet";
    $("defi-scanner-connect").hidden = page.status !== "signed-out";
    $("defi-scanner-rescan").hidden = !wallet || inBar;
    $("defi-scanner-own").hidden = !entered || !page.wallet;
    $("defi-scanner-disconnect").hidden = page.signedIn || !page.wallet || !!entered;
    if (!wallet) {
      turn++;
      running = null;
      clearResult();
      setNotice(null);
      $("defi-scanner-wallet").textContent = NO_WALLET[page.status];
    }
  }

  // The same address again keeps its result; Rescan is what replaces it.
  function show(address) {
    entered = address && String(address).toLowerCase() !== String(page.wallet || "").toLowerCase() ? address : null;
    update();
    const wallet = shown();
    if (wallet && !(last && last.wallet === wallet)) scan(wallet);
  }

  function submitted(ev) {
    ev.preventDefault();
    const field = $("defi-scanner-address"), msg = $("defi-scanner-address-msg"), text = field.value.trim();
    // The sentences of the address field on /dashboard/score/ (score-lookup.js).
    const wrong = !text ? "Enter an address first."
      : /^0x[0-9a-f]{40}$/i.test(text) ? ""
      : /\.eth$/i.test(text) ? "ENS names are not supported. Paste the 0x address instead."
      : "That is not a wallet address. An address is 0x followed by 40 characters (0–9 and a–f).";
    msg.textContent = wrong;
    field.setAttribute("aria-invalid", wrong ? "true" : "false");
    if (wrong) { field.focus(); return; }
    field.value = "";
    show(text);
    $("defi-scanner").focus();
  }

  function init() {
    if (!$("defi-scanner")) return; // widget not on this page
    injectStyle();

    const rescan = () => { if (shown()) scan(shown(), true); };
    $("defi-scanner-connect").addEventListener("click", (ev) => window.DefiWallet.connect(ev.currentTarget));
    $("defi-scanner-rescan").addEventListener("click", rescan);
    $("defi-scanner-own").addEventListener("click", () => { show(null); $("defi-scanner").focus(); });
    $("defi-scanner-disconnect").addEventListener("click", () => { window.DefiWallet.disconnect(); $("defi-scanner").focus(); });
    $("defi-scanner-form").addEventListener("submit", submitted);
    // The button in the bar, which is about the address on the page.
    document.addEventListener("defi:scan", rescan);
    setInterval(() => { if (last && !running) sayWhen(); }, 30000);

    window.DefiWallet.onPageWallet((now) => {
      const other = String(now.wallet || "") !== String(page.wallet || "");
      page = now;
      if (other) show(null); else update();
    });
  }

  // Deferred scripts run while readyState is "interactive": wait for all of
  // them, because wallet-connect.js can come after this one.
  if (document.readyState !== "complete") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
