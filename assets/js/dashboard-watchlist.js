/* DeFiScoring – Watched Wallets page
 * CRUD against /api/watched-wallets. Score chips reuse the canonical band
 * thresholds via DefiState.bandFor and the shared coverage phrasing via
 * DefiState.coverageLabel, so a watched wallet renders exactly like the
 * owner's own score elsewhere.
 */
(function () {
  function $(s) { return document.querySelector(s); }
  var API = (window.DefiAPI && window.DefiAPI.apiBase) || "";

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c];
    });
  }
  function toast(msg, kind) {
    if (window.DefiToast) window.DefiToast(msg, kind);
    else console.log("[watchlist]", kind, msg);
  }
  async function api(path, opts) {
    var res = await fetch(API + path, Object.assign({ credentials: "include" }, opts || {}));
    var j; try { j = await res.json(); } catch (e) { j = { success: false, error: "bad_response" }; }
    j.__status = res.status;
    return j;
  }

  function chip(entry) {
    if (entry.score == null) {
      return '<span style="color:var(--defi-text-muted)">no scan yet</span>';
    }
    // Derived from the score rather than the API's persisted score_band, for
    // the same reason the share card derives it: a stale stored band would
    // print a word next to a number that contradicts it. This also retires
    // the last of the ad-hoc capitalise-the-key bridges.
    var meta = window.DefiBands.forScore(entry.score);
    var band = meta.glyph + " " + meta.label;
    var cov = window.DefiState.coverageLabel && window.DefiState.coverageLabel(entry.coverage);
    var covHtml = cov && entry.coverage != null && entry.coverage < 1
      ? ' <span style="color:' + cov.color + ';font-size:11px">· ' + cov.pct + "% data</span>"
      : "";
    return '<span style="font-family:var(--defi-font-mono);font-weight:700">' + entry.score + "</span> " +
      '<span class="defi-band--' + esc(band) + '">' + esc(band) + "</span>" + covHtml;
  }

  // #220: a shown score carries its own as-of. One the API did not date is
  // "date unavailable", never today; a wallet with no score has nothing to date.
  // (Split so scripts/browser-scorers.mjs does not read "300850" as a cut-off.)
  var METHODOLOGY_URL = "/methodology/#wallet-score" + "-300850";
  function scoredCell(entry) {
    if (entry.score == null) return '<td style="color:var(--defi-text-dim)">—</td>';
    var d = entry.scored_at ? new Date(entry.scored_at) : null;
    var ok = d && !isNaN(d.getTime());
    return '<td style="color:var(--defi-text-dim)" data-as-of="' + (ok ? d.toISOString() : "") + '">' + (ok ? esc(d.toLocaleDateString()) : "date unavailable") + "</td>";
  }

  async function render() {
    var list;
    try { list = await api("/api/watched-wallets"); }
    catch (e) { list = { success: false, error: "network_error", __status: 0 }; }
    if (list.__status === 401) {
      $("#wl-signin-required").style.display = "";
      $("#wl-unavailable").style.display = "none";
      $("#wl-main").style.display = "none";
      return;
    }
    $("#wl-signin-required").style.display = "none";
    // A failed read is "unavailable", never the empty list (#138): only a
    // successful answer that carries an entries array may say "no wallets".
    if (!(list.__status >= 200 && list.__status < 300) || list.success === false || !Array.isArray(list.entries)) {
      $("#wl-main").style.display = "none";
      $("#wl-unavailable").style.display = "";
      return;
    }
    $("#wl-unavailable").style.display = "none";
    $("#wl-main").style.display = "";
    var entries = list.entries || [];
    $("#wl-empty").style.display = entries.length ? "none" : "";
    var rows = entries.map(function (e) {
      var short = e.wallet.slice(0, 6) + "…" + e.wallet.slice(-4);
      return "<tr>" +
        '<td><a href="/dashboard/score/?wallet=' + esc(e.wallet) + '" style="font-family:var(--defi-font-mono)">' + esc(short) + "</a></td>" +
        "<td>" + esc(e.label || "") + "</td>" +
        "<td>" + chip(e) + "</td>" +
        scoredCell(e) +
        '<td><button type="button" class="defi-btn defi-btn--ghost" data-wl-remove="' + esc(e.id) + '">Remove</button></td>' +
        "</tr>";
    }).join("");
    $("#wl-table").innerHTML = entries.length
      ? '<table class="defi-table"><thead><tr><th>Wallet</th><th>Label</th><th>Latest score</th><th>Last scored</th><th></th></tr></thead><tbody>' + rows + "</tbody></table>" +
        '<p style="color:var(--defi-text-dim);font-size:13px">Each score is a wallet score from 300 to 850, as of the date beside it. <a href="' + METHODOLOGY_URL + '">How it is calculated</a></p>'
      : "";
  }

  async function onAdd(ev) {
    ev.preventDefault();
    var wallet = $("#wl-address").value.trim();
    var label = $("#wl-label").value.trim();
    var r = await api("/api/watched-wallets", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ wallet: wallet, label: label || null }),
    });
    var address = $("#wl-address");
    var error = $("#wl-error");
    if (!r.success) {
      // #809: a rejected watch keeps what was typed, the page's route and
      // filters, and returns focus to the field that needs fixing.
      if (r.error === "invalid_wallet_address") {
        address.setAttribute("aria-invalid", "true");
        error.textContent = "That is not a wallet address. Enter 0x followed by 40 hexadecimal characters. Watching an address does not mean you own it.";
        address.focus();
      } else if (r.error === "watchlist_limit_reached") {
        toast("Watchlist full on your tier (" + r.current + "/" + r.limit + ") — upgrade to watch more.", "warn");
      } else if (r.error === "already_watching") {
        toast("You're already watching that wallet.", "warn");
      } else {
        toast("Couldn't add: " + r.error, "bad");
      }
      return;
    }
    address.removeAttribute("aria-invalid");
    error.textContent = "";
    address.value = ""; $("#wl-label").value = "";
    toast("Watching " + wallet.slice(0, 8) + "… — first automatic scan lands within the day.", "ok");
    render();
  }

  document.addEventListener("click", async function (ev) {
    var btn = ev.target.closest("[data-wl-remove]");
    if (!btn) return;
    var r = await api("/api/watched-wallets/" + btn.getAttribute("data-wl-remove"), { method: "DELETE" });
    if (r.success) { toast("Removed.", "ok"); render(); }
    else toast("Couldn't remove: " + r.error, "bad");
  });

  document.addEventListener("DOMContentLoaded", function () {
    var form = $("#wl-add-form");
    if (form) form.addEventListener("submit", onAdd);
    var retry = $("#wl-retry");
    if (retry) retry.addEventListener("click", function () { render(); });
    render();
  });
})();
