/* DeFi Scoring – research-changelog.js
 *
 * Public changelog at /research/changelog/ (#220). Newest first; every entry
 * has a stable anchor (#cl-…) so ratings, notes and the feed can deep-link to
 * it. ?type=model|data-source|coverage|policy|correction filters the list and
 * survives reload and back/forward.
 *
 * States: loading, loaded, empty (no entries at all), filtered with no match
 * (says so and offers "All changes"), unavailable. Tested in
 * test/research-rating-a11y.cjs.
 */
(function () {
  "use strict";
  var S = window.DefiStatus, SRC = window.DefiResearchSource;
  var view = document.getElementById("research-changelog");
  if (!view || !S || !SRC) return;
  var body = document.getElementById("rl-body");
  var banners = document.getElementById("rl-banners");
  var LABEL = { model: "Model", "data-source": "Data source", coverage: "Coverage", policy: "Policy", correction: "Correction" };

  function esc(s) { return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }
  function typeParam() { var t = new URLSearchParams(location.search).get("type") || ""; return LABEL[t] ? t : ""; }

  function filter(types, cur) {
    return '<form class="rl-filter" data-filter><label for="rl-type">Type of change</label> <select id="rl-type" name="type">' +
      '<option value="">All changes</option>' + types.map(function (t) {
        return '<option value="' + esc(t) + '"' + (t === cur ? " selected" : "") + ">" + esc(LABEL[t] || t) + "</option>";
      }).join("") + "</select></form>";
  }

  function entry(e) {
    var assets = (e.asset_ids || []).length
      ? '<p class="rs-sub">Assets named: ' + e.asset_ids.map(function (id) { var n = (e.asset_labels || {})[id];
        return '<a href="/research/asset/?id=' + esc(id) + '">' + esc(n || id) + "</a>" + (n ? ' <span class="rs-id">' + esc(id) + "</span>" : ""); }).join(", ") + "</p>" : "";
    return '<li id="' + esc(e.id) + '" data-entry data-type="' + esc(e.type) + '" tabindex="-1">' +
      '<h2 class="rl-h"><span class="rl-type">' + esc(LABEL[e.type] || e.type) + '</span><time datetime="' + esc(e.date) + '">' + esc(e.date) + "</time> · " + esc(e.title) + "</h2>" +
      "<p>" + esc(e.summary) + "</p>" + (e.effect ? '<p><strong>Effect:</strong> ' + esc(e.effect) + "</p>" : "") +
      ((e.model_versions || []).length ? '<p class="rs-sub">Model version: ' + e.model_versions.map(esc).join(", ") + "</p>" : "") +
      (e.transition_id ? '<p class="rs-sub">Transition record: ' + esc(e.transition_id) + "</p>" : "") + assets +
      '<p><a href="' + esc(e.url || "#" + e.id) + '" data-anchor>Link to this entry<span class="defi-sr-only">: ' + esc(e.title) + "</span></a></p></li>";
  }

  var seq = 0; // the newest load; an answer for an older address is dropped
  async function load() {
    var my = ++seq;
    var cur = typeParam();
    S.render(body, "loading", { title: "Changelog", view: view });
    var ans = await SRC.changelog({ type: cur });
    if (my !== seq) return false; // a newer load owns the page
    body.removeAttribute("aria-busy");
    if (!ans.ok) {
      banners.innerHTML = "";
      body.innerHTML = S.block("unavailable", { title: "Changelog", missing: ans.message, action: { label: "Try again", href: location.href } });
      S.announce(view, "Changelog unavailable.");
      return;
    }
    banners.innerHTML = ans.demo ? S.block("demo", { title: "Changelog", detail: "Synthetic demo entries that describe the demo fixtures, not published methodology changes." }) : "";
    if (!ans.total) {
      body.innerHTML = S.block("empty", { title: "Changelog", detail: "No change has been recorded yet." });
      S.announce(view, "No changes recorded.");
      return;
    }
    var h = filter(ans.types, cur);
    if (!ans.entries.length) {
      h += S.block("empty", { title: "Changelog", detail: "No " + (LABEL[cur] || cur).toLowerCase() + " change has been recorded. " + ans.total + " other change" + (ans.total === 1 ? " is" : "s are") + " listed under All changes.",
        action: { label: "All changes", href: "/research/changelog/" } });
    } else {
      h += '<p class="rs-sub" data-count>' + ans.entries.length + " of " + (ans.older ? "the latest " : "") + ans.total + " changes" + (cur ? " · " + esc(LABEL[cur]) : "") + ", newest first</p>" +
        '<ol class="rl-list" reversed>' + ans.entries.map(entry).join("") + "</ol>";
    }
    body.innerHTML = h;
    S.announce(view, ans.entries.length + " changes shown.");
    if (location.hash) {
      var el = document.getElementById(decodeURIComponent(location.hash.slice(1)));
      if (el) { el.scrollIntoView(); el.focus({ preventScroll: true }); }
    }
  }

  view.addEventListener("change", function (e) {
    if (e.target && e.target.id === "rl-type") {
      var v = e.target.value;
      history.pushState(null, "", "/research/changelog/" + (v ? "?type=" + encodeURIComponent(v) : ""));
      load().then(function (r) { var s = r !== false && document.getElementById("rl-type"); if (s) s.focus(); });
    }
  });
  view.addEventListener("submit", function (e) { e.preventDefault(); });
  window.addEventListener("popstate", function () { load().then(function (r) { if (r !== false) SRC.focusHeading(true); }); });
  load().then(function () { SRC.focusHeading(); });
})();
