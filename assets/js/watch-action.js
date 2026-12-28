/* DeFi Scoring – watch-action.js
 *
 * The "Watch" control on index rows, the asset page and compare columns
 * (#226). A <details> disclosure: nothing is fetched until it is opened. Once
 * open it lists the signed-in user's asset watchlists as checkboxes; ticking
 * one adds the asset (PUT …/items/{asset_id}), clearing it removes it. A
 * failed write puts the checkbox back and says why. Signed-out it explains
 * and links to sign-in; nothing is kept in the browser.
 *
 *   DefiWatch.html({ asset_id, name })  → the disclosure markup
 *   DefiWatch.wire(rootEl)               → one listener for every disclosure
 * Needs DefiWatchlist.api (asset-watchlist.js) and DefiAccess.
 */
(function (root) {
  "use strict";
  function esc(s) { return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }

  function html(a) {
    return '<details class="defi-watch" data-watch="' + esc(a.asset_id) + '" data-watch-name="' + esc(a.name) + '"><summary>Watch<span class="defi-sr-only"> ' + esc(a.name) + "</span></summary>" +
      '<div class="defi-watch__body"></div></details>';
  }

  // A page may load asset-watchlist.js and access-state.js after the script
  // that draws this control (the asset page does, #537): every deferred
  // script has run by DOMContentLoaded, so wait for it before using them.
  function scriptsRun() {
    var doc = root.document;
    return !doc || doc.readyState !== "loading" ? Promise.resolve()
      : new Promise(function (r) { doc.addEventListener("DOMContentLoaded", r, { once: true }); });
  }

  async function open(d) {
    var box = d.querySelector(".defi-watch__body");
    var id = d.getAttribute("data-watch"), name = d.getAttribute("data-watch-name");
    box.innerHTML = '<p class="rs-sub">Loading your lists…</p>';
    await scriptsRun();
    var W = root.DefiWatchlist, A = root.DefiAccess;
    var r = await W.api("GET", "?visit=0");
    if (r.status === 401) { box.innerHTML = A.html(r, { feature: "Watching an asset" }); return; }
    if (!r.ok || !r.body || !Array.isArray(r.body.lists)) {
      box.innerHTML = '<p class="rs-sub" data-watch-state="unavailable">Asset watchlists are not available ' + (r.status === 404 ? "yet" : "right now") + ". Nothing was saved.</p>";
      return;
    }
    var lists = r.body.lists;
    if (!lists.length) {
      box.innerHTML = '<p>You have no asset watchlists yet. <a href="/research/watchlists/">Create a list</a>, then come back to watch ' + esc(name) + ".</p>";
      return;
    }
    box.innerHTML = '<fieldset><legend>Watch ' + esc(name) + " on</legend>" + lists.map(function (l) {
      var on = l.items.some(function (x) { return x.asset_id === id; });
      return '<label><input type="checkbox" data-watch-list="' + esc(l.list_id) + '"' + (on ? " checked" : "") + "> " + esc(l.name) + "</label>";
    }).join("") + '</fieldset><div data-watch-msg></div><p><a href="/research/watchlists/">Manage asset watchlists</a></p>';
  }

  async function toggle(cb) {
    var d = cb.closest(".defi-watch"), W = root.DefiWatchlist, A = root.DefiAccess;
    var id = d.getAttribute("data-watch"), name = d.getAttribute("data-watch-name"), list = cb.getAttribute("data-watch-list");
    var msg = d.querySelector("[data-watch-msg]"), want = cb.checked, label = cb.parentNode.textContent.trim();
    if (cb.getAttribute("aria-busy") === "true") { cb.checked = !want; return; }
    cb.setAttribute("aria-busy", "true"); // not disabled: disabling would drop keyboard focus
    msg.innerHTML = "";
    var r = await W.api(want ? "PUT" : "DELETE", "/" + encodeURIComponent(list) + "/items/" + encodeURIComponent(id), want ? {} : null);
    cb.removeAttribute("aria-busy");
    var unsure = false;
    if (r.status === 0 || r.status >= 500) {
      var now = await W.api("GET", ""), l = now.ok && now.body && Array.isArray(now.body.lists) && now.body.lists.filter(function (x) { return x.list_id === list; })[0];
      unsure = !(now.ok && now.body && Array.isArray(now.body.lists));
      if (l && l.items.some(function (x) { return x.asset_id === id; }) === want) r = { ok: true, status: 200 };
    }
    if (r.ok || (want && r.status === 409 && r.body.error === "duplicate")) {
      msg.innerHTML = '<p class="rs-sub" role="status">' + esc(name) + (want ? " added to " : " removed from ") + esc(label) + ".</p>";
      return;
    }
    cb.checked = !want; // the server did not change: show what is true
    var next = r.body && r.body.successor_id;
    if (r.status === 409 && r.body.error === "asset_retired") {
      msg.innerHTML = '<p class="aw-err" role="alert">' + esc(name) + " was not added to " + esc(label) + ": it is retired, so it cannot be added to a list." +
        (next ? ' <a href="/research/asset/?id=' + encodeURIComponent(next) + '">Open the asset that replaced it</a>' : "") + "</p>";
    } else msg.innerHTML = r.status === 401 || r.status === 402 || r.status === 429 ? A.html(r, { feature: "Watching an asset" })
      : '<p class="aw-err" role="alert">' + esc(name) + " was not " + (want ? "added to " : "removed from ") + esc(label) + (r.status === 404 ? ": the list or asset no longer exists." : ". Try again.") + "</p>";
    if (unsure) msg.innerHTML = '<p class="aw-err" role="alert">No answer arrived, so we cannot tell whether ' + esc(name) + " was " + (want ? "added to " : "removed from ") + esc(label) + ". Open this menu again to see.</p>";
    cb.focus();
  }

  function wire(rootEl) {
    if (!rootEl || rootEl.__defiWatch) return;
    rootEl.__defiWatch = true;
    rootEl.addEventListener("toggle", function (e) {
      var d = e.target;
      if (d.classList && d.classList.contains("defi-watch") && d.open && !d.__loaded) { d.__loaded = true; open(d).then(function () { d.__loaded = false; }); }
    }, true);
    rootEl.addEventListener("change", function (e) {
      if (e.target && e.target.hasAttribute && e.target.hasAttribute("data-watch-list")) toggle(e.target);
    });
  }

  root.DefiWatch = { html: html, wire: wire };
})(typeof window !== "undefined" ? window : globalThis);
