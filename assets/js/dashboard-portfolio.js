(function () {
  function colorForRisk(r) {
    const t = Math.max(0, Math.min(1, r / 100));
    const hue = (1 - t) * 130;
    return "hsl(" + hue + ", 70%, 65%)";
  }
  // Currency-aware formatter. The currency is the response `fiat` (what the
  // figures are in), never the local preference (#73).
  function fmtFiat(n, currency) {
    const ccy = (currency || "USD").toUpperCase(); // #73: a figure with no stated currency is USD
    // An unpriced value (null, missing or non-finite) is never shown as 0 (#73, #124).
    if (n == null || !Number.isFinite(Number(n))) return "unpriced";
    try {
      return new Intl.NumberFormat(undefined, {
        style: "currency", currency: ccy, maximumFractionDigits: 2,
      }).format(n || 0);
    } catch (_e) {
      return ccy + " " + (Math.round((n || 0) * 100) / 100).toLocaleString();
    }
  }
  function fmtAmt(n, sym) { return (Math.round(n * 10000) / 10000) + " " + sym; }

  function setNotice(id, text) {
    const el = document.getElementById(id);
    if (!el) return;
    if (!text) { el.style.display = "none"; el.textContent = ""; return; }
    el.style.display = ""; el.textContent = text;
  }

  // A holding the spam filter left out is missing from the list and the total, so the page says so. A chain
  // whose left-out tokens could not be counted is named as such, never as 0. A failed chain is not this note's.
  function hiddenNote(data) {
    const n = data.hiddenTokenCount;
    const uncounted = (Array.isArray(data.chains) ? data.chains : [])
      .filter((c) => c && c.hiddenTokenCount === null && !(c.errors && c.errors.length)).map((c) => c.chainName);
    return [
      n > 0 ? n + (n === 1 ? " token was" : " tokens were") + " left out as likely spam and " + (n === 1 ? "is" : "are") + " not in the total." : "",
      uncounted.length ? "On " + uncounted.join(", ") + ", tokens that look like spam were left out without being counted." : "",
    ].filter(Boolean).join(" ");
  }

  async function refresh() {
    const wallet = window.DefiState.wallet;
    const empty = document.getElementById("port-empty");
    const main = document.getElementById("port-main");
    if (!wallet) { empty.style.display = ""; main.style.display = "none"; document.dispatchEvent(new CustomEvent("defi:portfolio-loaded", { detail: null })); return; }
    empty.style.display = "none"; main.style.display = "";

    setNotice("port-notice", "Loading on-chain balances…");
    try {
      const data = await window.DefiAPI.getPortfolio(wallet);
      // The handler returns `portfolioFiat` in the requested currency; fall
      // back to legacy `total_value_usd` for the snapshot path which still
      // emits dollar-denominated numbers from public RPC reads.
      const rawTotal = data.portfolioFiat != null ? data.portfolioFiat : data.total_value_usd;
      const total = rawTotal == null ? null : Number(rawTotal);
      const fiat = (data.fiat || "USD").toUpperCase();
      document.getElementById("port-total").textContent = data.unavailable ? "—" : fmtFiat(total, fiat);
      document.getElementById("port-count").textContent = data.unavailable ? "—" : data.positions.length;

      const heat = document.getElementById("port-heatmap");
      if (data.unavailable) {
        heat.innerHTML = '<div class="defi-empty">Balances could not be read just now.</div>';
      } else if (data.positions.length === 0) {
        heat.innerHTML = '<div class="defi-empty">No native balances detected on Phase 1 chains.</div>';
      } else {
        heat.innerHTML = data.positions.map((p) =>
          (p.risk == null ? '<div class="defi-heat-cell defi-heat-cell--unrated">' : '<div class="defi-heat-cell" style="background:' + colorForRisk(p.risk) + '">') +
            '<div class="defi-heat-cell__name">' + p.name + '</div>' +
            '<div class="defi-heat-cell__val">' + p.chain + ' · ' + fmtFiat(p.value_usd, fiat) + '</div>' +
            '<div class="defi-heat-cell__val">' + fmtAmt(p.amount, p.symbol) + '</div>' +
          '</div>'
        ).join("");
      }

      const tbody = document.getElementById("port-tbody");
      tbody.innerHTML = data.positions
        .slice().sort((a, b) => (b.value_usd ?? -Infinity) - (a.value_usd ?? -Infinity))
        .map((p) =>
          '<tr>' +
            '<td>' + p.name + '</td>' +
            '<td>' + p.chain + '</td>' +
            '<td>' + fmtFiat(p.value_usd, fiat) + '</td>' +
            '<td>' + (p.risk != null ? p.risk + ' / 100' : '—') + '</td>' +
          '</tr>'
        ).join("");

      // #73: figures are in `data.fiat`. When the requested currency's rate
      // was unavailable the worker priced in USD; say so rather than relabel.
      const fxNote = data.requested_fiat && data.fiat && data.requested_fiat !== data.fiat
        ? "Shown in " + data.fiat + ": the USD→" + data.requested_fiat + " rate is unavailable right now." : "";
      setNotice("port-notice", [fxNote, hiddenNote(data), data.notice || ""].filter(Boolean).join(" "));
      // #743: the flag-gated "Create a report" link on this page listens for
      // this. The data stays in the page; nothing is sent anywhere.
      document.dispatchEvent(new CustomEvent("defi:portfolio-loaded", { detail: data }));
    } catch (e) {
      console.error(e);
      // Figures from an earlier read must not stay beside a failure (#1043).
      ["port-total", "port-count"].forEach((id) => { document.getElementById(id).textContent = "—"; });
      ["port-heatmap", "port-tbody"].forEach((id) => { document.getElementById(id).innerHTML = ""; });
      document.dispatchEvent(new CustomEvent("defi:portfolio-loaded", { detail: null }));
      setNotice("port-notice", e.status === 401 ? "Your session has ended. Sign in again to see your balances. Nothing was deleted."
        : e.status === 403 ? "You do not have access to these balances."
        : "Unable to load balances: " + e.message);
    }
  }

  document.addEventListener("DOMContentLoaded", refresh);
  document.addEventListener("defi:wallet-changed", refresh);
  document.addEventListener("defi:scan", refresh);
  // P5 — re-fetch in the new currency when the topbar dropdown changes.
  document.addEventListener("defi:fiat-changed", refresh);
})();
