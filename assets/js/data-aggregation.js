/* DeFi Scoring – data-aggregation.js
 *
 * Live market data from three public sources, no API keys: DeFiLlama (top
 * protocols, Aave V3 by chain) and CoinGecko (spot prices). Each card stands
 * alone: when one source fails, the others still show. Refreshes every 60 s,
 * only while the tab is visible, to spare CoinGecko's free tier.
 */
(function () {
  if (window.__defiDataAggInit) return;
  window.__defiDataAggInit = true;

  const STYLE_ID = "defi-dataagg-style";
  const CSS = `
    .defi-dataagg{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:16px}
    .defi-dataagg__card{border:1px solid var(--defi-border,rgba(148,163,184,.25));border-radius:14px;padding:18px;background:var(--defi-card-bg,rgba(15,23,42,.4));color:var(--defi-text,#e6ebff);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
    .defi-dataagg__head{display:flex;justify-content:space-between;align-items:baseline;margin-bottom:14px}
    .defi-dataagg__title{margin:0;font-size:13px;font-weight:700;text-transform:uppercase;letter-spacing:.06em}
    .defi-dataagg__source{font-size:12px;color:var(--defi-text-dim,#94a3b8);font-weight:600}
    .defi-dataagg__list{margin:0;padding:0;list-style:none}
    .defi-dataagg__row{display:flex;justify-content:space-between;align-items:baseline;padding:8px 0;border-bottom:1px solid rgba(148,163,184,.1);font-size:13px}
    .defi-dataagg__row:last-child{border-bottom:none}
    .defi-dataagg__label{color:var(--defi-text,#e6ebff)}
    .defi-dataagg__sublabel{display:block;font-size:12px;color:var(--defi-text-dim,#94a3b8);margin-top:2px}
    .defi-dataagg__value{font-variant-numeric:tabular-nums;font-weight:600;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
    .defi-dataagg__value--up{color:#4ade80}
    .defi-dataagg__value--down{color:#fca5a5}
    .defi-dataagg__delta{display:block;font-size:12px;font-weight:500;margin-top:2px}
    .defi-dataagg__loading{font-size:12px;color:var(--defi-text-dim,#94a3b8);font-style:italic}
    .defi-dataagg__error{font-size:12px;color:#fca5a5;line-height:1.5}
    .defi-dataagg__meta{font-size:12px;color:var(--defi-text-dim,#94a3b8);margin-top:12px;text-align:right}
  `;

  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const s = document.createElement("style");
    s.id = STYLE_ID; s.textContent = CSS;
    document.head.appendChild(s);
  }

  function fmtUsd(n) {
    if (n == null || isNaN(n)) return "—";
    if (n >= 1e9) return "$" + (n / 1e9).toFixed(2) + "B";
    if (n >= 1e6) return "$" + (n / 1e6).toFixed(2) + "M";
    if (n >= 1e3) return "$" + (n / 1e3).toFixed(1) + "k";
    if (n >= 1) return "$" + n.toFixed(2);
    return "$" + n.toFixed(4);
  }
  function fmtPrice(n) {
    if (n == null || isNaN(n)) return "—";
    return "$" + n.toLocaleString(undefined, { maximumFractionDigits: n >= 1 ? 2 : 4 });
  }
  function fmtPct(n) {
    if (n == null || isNaN(n)) return "";
    const sign = n >= 0 ? "+" : "";
    return sign + n.toFixed(2) + "%";
  }
  function escapeHtml(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c])); }

  function card(title, source, body) {
    return '<div class="defi-dataagg__card">' +
      '<div class="defi-dataagg__head">' +
        '<h3 class="defi-dataagg__title">' + escapeHtml(title) + '</h3>' +
        '<span class="defi-dataagg__source">' + escapeHtml(source) + '</span>' +
      '</div>' + body + '</div>';
  }

  // `change` is the 24-hour change in percent, or null.
  function rowHtml(label, sub, value, change) {
    return '<li class="defi-dataagg__row">' +
      '<span class="defi-dataagg__label">' + escapeHtml(label) +
        '<span class="defi-dataagg__sublabel">' + escapeHtml(sub) + '</span></span>' +
      '<span class="defi-dataagg__value">' + value +
        (change == null ? "" : '<span class="defi-dataagg__delta defi-dataagg__value--' + (change >= 0 ? "up" : "down") + '">' + fmtPct(change) + ' 24h</span>') +
      '</span></li>';
  }
  const list = (rows) => '<ul class="defi-dataagg__list">' + rows.join("") + '</ul>';

  async function fetchTopProtocols() {
    const res = await fetch("https://api.llama.fi/protocols");
    if (!res.ok) throw new Error("HTTP " + res.status);
    const data = await res.json();
    return data
      .filter((p) => typeof p.tvl === "number" && p.tvl > 0)
      .sort((a, b) => b.tvl - a.tvl)
      .slice(0, 6)
      .map((p) => ({
        name: p.name,
        tvl: p.tvl,
        category: p.category || "DeFi",
        change1d: typeof p.change_1d === "number" ? p.change_1d : null,
      }));
  }
  function renderTopProtocols(top) {
    return card("Top TVL Protocols", "DeFiLlama", list(top.map((p) => rowHtml(p.name, p.category, fmtUsd(p.tvl), p.change1d))));
  }

  async function fetchPrices() {
    const url = "https://api.coingecko.com/api/v3/simple/price?ids=bitcoin,ethereum,usd-coin&vs_currencies=usd&include_24hr_change=true";
    const res = await fetch(url);
    if (!res.ok) throw new Error("HTTP " + res.status);
    return res.json();
  }
  function renderPrices(d) {
    return card("Spot prices", "CoinGecko", list([["BTC", "Bitcoin", "bitcoin"], ["ETH", "Ethereum", "ethereum"], ["USDC", "USD Coin", "usd-coin"]].map(([sym, name, id]) => {
      const item = d[id] || {};
      return rowHtml(sym, name, fmtPrice(item.usd), typeof item.usd_24h_change === "number" ? item.usd_24h_change : null);
    })));
  }

  async function fetchAaveV3() {
    const res = await fetch("https://api.llama.fi/protocol/aave-v3");
    if (!res.ok) throw new Error("HTTP " + res.status);
    const data = await res.json();
    const ctv = data.currentChainTvls || {};
    // Filter out borrowed/staking variants — keep base chain TVL keys (no dash).
    const rows = Object.entries(ctv)
      .filter(([k, v]) => !k.includes("-") && typeof v === "number" && v > 0)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([chain, tvl]) => ({ chain, tvl }));
    return rows;
  }
  function renderAaveV3(rows) {
    const total = rows.reduce((s, r) => s + r.tvl, 0);
    return card("Aave V3 TVL by chain", "DeFiLlama", list(rows.map((r) => rowHtml(r.chain, (total ? (r.tvl / total) * 100 : 0).toFixed(1) + "% of protocol", fmtUsd(r.tvl), null))));
  }

  function renderError(title, source, reason) {
    console.warn("[data-aggregation] " + title + " not read:", reason);
    return card(title, source, '<div class="defi-dataagg__error"><p style="margin:0 0 10px">' + escapeHtml(source) + ' did not answer, so these figures could not be loaded.</p>' +
      '<button type="button" class="defi-btn defi-btn--ghost" data-dataagg-retry aria-label="Try again: ' + escapeHtml(title) + '">Try again</button></div>');
  }
  function renderLoading(title, source) {
    return card(title, source, '<div class="defi-dataagg__loading">Loading…</div>');
  }

  async function fetchDeFiData() {
    const container = document.getElementById("data-aggregation-container");
    if (!container) return;
    injectStyle();

    container.innerHTML =
      '<div class="defi-dataagg">' +
        renderLoading("Top TVL Protocols", "DeFiLlama") +
        renderLoading("Spot prices", "CoinGecko") +
        renderLoading("Aave V3 TVL by chain", "DeFiLlama") +
      '</div>';

    const [top, prices, aave] = await Promise.allSettled([
      fetchTopProtocols(),
      fetchPrices(),
      fetchAaveV3(),
    ]);

    const html =
      '<div class="defi-dataagg">' +
        (top.status === "fulfilled"    ? renderTopProtocols(top.value) : renderError("Top TVL Protocols", "DeFiLlama", top.reason)) +
        (prices.status === "fulfilled" ? renderPrices(prices.value)    : renderError("Spot prices", "CoinGecko", prices.reason)) +
        (aave.status === "fulfilled"   ? renderAaveV3(aave.value)      : renderError("Aave V3 TVL by chain", "DeFiLlama", aave.reason)) +
      '</div>' +
      '<div class="defi-dataagg__meta">Updated ' + new Date().toLocaleTimeString() + ' · auto-refreshes every 60s while visible</div>';
    container.innerHTML = html;
    container.querySelectorAll("[data-dataagg-retry]").forEach((b) => b.addEventListener("click", async () => {
      await fetchDeFiData();
      // The pressed button was drawn anew, or its card has figures now.
      container.tabIndex = -1;
      (container.querySelector("[data-dataagg-retry]") || container).focus({ preventScroll: true });
    }));
  }

  // The script is deferred, so the page is complete here.
  if (document.getElementById("data-aggregation-container")) {
    fetchDeFiData();
    setInterval(() => { if (!document.hidden) fetchDeFiData(); }, 60000);
    document.addEventListener("visibilitychange", () => { if (!document.hidden) fetchDeFiData(); });
  }
})();
