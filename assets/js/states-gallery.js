/* DeFi Scoring – states-gallery.js
 *
 * Fills /dashboard/states-gallery/ (dashboard/states-gallery.html) from
 * fixtures so every data state can be reviewed and browser-tested without an
 * API. Fixture data only; nothing here is fetched.
 */
(function () {
  "use strict";
  var S = window.DefiStatus;
  if (!S) return;
  var AS_OF = "2026-12-01T09:00:00Z"; // pinned fixture ds-demo-2026-12-01

  // Per-state example copy: what is missing, since when, what still holds.
  var EXAMPLES = {
    "loading": { title: "Portfolio value" },
    "empty": { title: "Alerts", detail: "No alerts have fired yet." },
    "observed_zero": { title: "Open borrow positions", detail: "Every lending market answered: no open borrows." },
    "no-holdings": { title: "Wallet 0x1111…1111", since: AS_OF, rely: "All 5 scored chains answered." },
    "unpriced": { title: "100,000 MIN", missing: "Price", since: AS_OF, rely: "Quantity 100,000 MIN is current; it is excluded from the priced subtotal." },
    "stale": { title: "NAV, TBL26", since: "2026-11-29T09:00:00Z", rely: "Last good value is shown with its date.", action: { label: "Methodology: freshness budgets", href: "/methodology/" } },
    "partial": { title: "Portfolio value", missing: "2 of 5 chains unavailable (Arbitrum One, Polygon)", since: AS_OF, rely: "Ethereum, Optimism and Base are current.", action: { label: "Retry the scan", href: "#g-scan" } },
    "unavailable": { title: "Portfolio value", missing: "All 5 chains unavailable", since: AS_OF, rely: "Nothing on this card. Your last saved snapshot is unaffected.", action: { label: "Retry the scan", href: "#g-scan" } },
    "insufficient": { title: "Wallet score", missing: "Fewer than 3 of 5 scored factors had evidence", since: AS_OF, rely: "Per-factor evidence below is still accurate." },
    "withheld": { title: "FLX rating", since: AS_OF, rely: "The previous dated rating stays in the timeline." },
    "demo": { title: "Asset index", since: AS_OF, detail: "These are fixed example figures from fixture ds-demo-2026-12-01, not live data." },
    "conflicting": { title: "Circulating supply, CVO", missing: "Issuer page and explorer differ by 4%", since: AS_OF, rely: "Both values are listed with their sources in the evidence table." },
    "error": { title: "Score trend", rely: "The data table below the chart is unaffected.", action: { label: "Reload", href: "" } },
    "signed-out": { title: "Saved views", action: { label: "Sign in", href: "/account/" } },
    "tier-limited": { title: "365-day history", rely: "The last 30 days are shown.", action: { label: "Compare plans", href: "/pricing/" } },
  };
  var VALUES = { "observed_zero": 0, "no-holdings": 0, "stale": 101.42, "partial": 350105, "demo": 1234.5 };
  var usd = function (v) { return "$" + Number(v).toLocaleString("en-US", { maximumFractionDigits: 2 }); };

  var blocks = document.getElementById("gallery-blocks");
  var tbody = document.querySelector("#gallery-table tbody");
  Object.keys(S.STATES).forEach(function (key) {
    var item = document.createElement("div");
    item.className = "defi-gallery__item";
    item.innerHTML = "<h3>" + key + "</h3>" + S.block(key, EXAMPLES[key] || {});
    blocks.appendChild(item);

    var tr = document.createElement("tr");
    tr.setAttribute("data-state-row", key);
    var v = Object.prototype.hasOwnProperty.call(VALUES, key) ? VALUES[key] : null;
    tr.innerHTML = '<th scope="row"><code>' + key + "</code></th><td>" + S.badge(key) +
      '</td><td class="num" style="text-align:right;font-variant-numeric:tabular-nums">' +
      S.figure(v, key, usd).replace(/</g, "&lt;") + "</td>";
    tbody.appendChild(tr);
  });

  // A chart region whose library failed: the block says so and points at the
  // table, which stays the readable presentation (#137).
  document.getElementById("gallery-chart").innerHTML =
    '<div class="defi-card__title">Score trend (12 months)</div>' +
    S.block("error", { title: "Chart could not be drawn", detail: "The chart library did not load.", rely: "The same values are in the data table." });

  // Scan fixtures (#138 acceptance): each maps to a labelled state.
  function chains(n, failed) {
    var names = ["Ethereum", "Optimism", "Arbitrum One", "Base", "Polygon"];
    return names.slice(0, n).map(function (name, i) {
      return i >= n - failed ? { chainName: name, errors: [{ source: "erc20", message: "timeout" }] } : { chainName: name, tokens: [] };
    });
  }
  var FIXTURES = [
    { id: "slow", title: "Slow response", scan: null },
    { id: "partial", title: "Provider failure on 2 of 5 chains", scan: { chains: chains(5, 2), positions: [{}, {}, {}] } },
    { id: "unavailable", title: "All chains failed", scan: { chains: chains(5, 5), positions: [] } },
    { id: "empty-wallet", title: "Verified empty wallet", scan: { chains: chains(5, 0), positions: [] } },
  ];
  var scanEl = document.getElementById("gallery-scan");
  FIXTURES.forEach(function (f) {
    var item = document.createElement("div");
    item.className = "defi-gallery__item";
    item.innerHTML = "<h3>" + f.title + '</h3><div data-fixture="' + f.id + '"></div>';
    scanEl.appendChild(item);
  });

  function settle(f) {
    var el = scanEl.querySelector('[data-fixture="' + f.id + '"]');
    var scan = f.scan || { chains: chains(5, 0), positions: [{}, {}] };
    var m = S.fromScan(scan);
    var ex = EXAMPLES[m.state] || {};
    if (!m.state) { el.removeAttribute("aria-busy"); el.innerHTML = '<p class="defi-card__value">' + usd(1234.5) + "</p>"; return; }
    S.render(el, m.state, { title: "Portfolio value", missing: m.missing, since: AS_OF, rely: ex.rely });
  }
  function run() {
    FIXTURES.forEach(function (f) {
      var el = scanEl.querySelector('[data-fixture="' + f.id + '"]');
      S.render(el, "loading", { title: "Portfolio value" });
    });
    FIXTURES.forEach(function (f) { setTimeout(function () { settle(f); }, f.id === "slow" ? 600 : 150); });
  }
  document.getElementById("gallery-replay").addEventListener("click", run);
  run();
})();
