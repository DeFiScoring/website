/* DeFi Scoring – asset-watchlist.js
 *
 * Asset watchlists page at /research/watchlists/ (#226). Signed-in and
 * personal: every list lives on the server (contract in #226,
 * /api/v1/watchlists/assets…). This script never writes a list to the
 * browser. Until those endpoints exist the page says so ("unavailable"); it
 * does not fall back to local storage.
 *
 * States: signed-out (explains, offers sign-in, creates nothing), loading,
 * no lists, empty list, loaded, item withheld / unranked / stale / coverage
 * lost / tombstoned (successor shown, item kept), quota reached, import
 * preview with unmatched items, legacy browser list found, save failed
 * (inline retry), unavailable.
 *
 * Items show the rating through DefiCitation and the change since added and
 * since the last visit as two dated values; nothing is computed beyond the
 * difference of two published numbers.
 */
(function (root) {
  "use strict";

  function usd(v) {
    if (window.DefiTable && window.DefiTable.fmt) return window.DefiTable.fmt(v, "usd");
    var parts = String(v).split("."), int = parts[0], out = "";
    while (int.length > 3) { out = "," + int.slice(-3) + out; int = int.slice(0, -3); }
    return "$" + int + out + (parts[1] ? "." + parts[1] : "");
  }

  var BAND = { low: "Low risk", moderate: "Moderate risk", elevated: "Elevated risk", high: "High risk", severe: "Severe risk" };
  var RANK_REASON = { tombstoned: "identifier retired", below_onboarding_threshold: "below the evidence threshold", missing_circulating_supply: "no circulating supply" };
  var UNMATCHED = { ambiguous: "More than one asset matches", unknown_asset: "Not in the dataset", unsupported_kind: "Not an asset" };

  function esc(s) { return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }
  function day(iso) { return iso ? String(iso).slice(0, 10) : "date not recorded"; }
  function base() { return (root.DEFI_API_BASE || "").replace(/\/$/, ""); }

  // One request to the #226 contract. Resolves { ok, status, body } and never
  // throws, so every caller renders a state.
  async function api(method, path, body) {
    try {
      var res = await root.fetch(base() + "/api/v1/watchlists/assets" + (path || ""), {
        method: method, credentials: "include",
        headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
      var j = null;
      try { j = await res.json(); } catch (e) { j = null; }
      return { ok: res.ok, status: res.status, body: j || {} };
    } catch (e) {
      return { ok: false, status: 0, body: { error: "network", message: e.message } };
    }
  }

  // "27 → 35 (+8) since added 2026-11-24". Both values are published ratings;
  // a missing or unscored side says so instead of inventing a change.
  function sinceText(from, to, label) {
    if (!from) return label + ": no earlier rating recorded";
    var when = " since " + label + " " + day(from.as_of);
    // Not scored now (withheld, partial, insufficient): no earlier number is
    // printed beside it, as on the asset page; the rating record keeps history.
    if (!to || to.value == null) return "not scored now; " + (from.value == null ? "also not scored" : "rated") + " at " + label + " " + day(from.as_of);
    if (from.value == null) return "not scored → " + to.value + "/100" + when;
    var d = to.value - from.value;
    return from.value + " → " + to.value + " (" + (d > 0 ? "+" : d < 0 ? "−" : "±") + Math.abs(d) + ")" + when +
      (from.band !== to.band ? "; band " + (BAND[from.band] || from.band) + " → " + (BAND[to.band] || to.band) : "") +
      (from.model_version && to.model_version && from.model_version !== to.model_version ? "; the model changed too" + (d ? ", so part of this may be the method" : "") : "") +
      (from.corrected ? "; the earlier figure was corrected later" : "");
  }

  // What the row shows, as data, so it can be tested without a browser.
  function itemView(it) {
    var g = it.rating || null, flags = [];
    var tomb = it.lifecycle && it.lifecycle.status === "tombstoned";
    if (tomb) flags.push({ state: "withheld", text: "Identifier retired" });
    if (g && g.value == null) flags.push({ state: g.withheld_reason === "override_withholding" || g.status === "withheld" ? "withheld" : g.status === "partially_assessed" ? "partial" : "insufficient",
      text: g.status === "partially_assessed" ? "Partially assessed" : "Not scored" });
    if (it.cap_status === "stale") flags.push({ state: "stale", text: "Cap stale" });
    if (it.coverage_state === "lost") flags.push({ state: "unavailable", text: "Coverage lost since " + day(it.coverage_since) });
    if (it.rating_unavailable) flags.push({ state: "unavailable", text: "Rating could not be read" });
    if (it.rank_status && it.rank_status !== "ranked" && !tomb) flags.push({ state: "insufficient", text: "Unranked" });
    return {
      tombstoned: tomb,
      successor: tomb && it.lifecycle.successor_id ? { id: it.lifecycle.successor_id, name: it.lifecycle.successor_name || it.lifecycle.successor_id } : null,
      rank: !it.rank_status ? "Not shown here" : it.rank_status === "ranked" || it.rank_status === "tied" ? "#" + it.rank + (it.rank_status === "tied" ? " (tied)" : "") : "Unranked" + (it.rank_reason ? ": " + (RANK_REASON[it.rank_reason] || it.rank_reason) : ""),
      // One formatter per quantity (#535): the shared module keeps every digit
      // of the API's decimal string, as the index and comparison do.
      cap: it.cap_usd != null && it.cap_status !== "unavailable" ? usd(it.cap_usd) : it.cap_status ? "No cap published" : "",
      capAsOf: it.cap_as_of,
      sinceAdded: it.rating_unavailable ? null : g || it.rating_at_added ? sinceText(it.rating_at_added, g, "added") : null,
      sinceVisit: it.rating_at_last_visit ? sinceText(it.rating_at_last_visit, g, "last visit") : null,
      flags: flags,
    };
  }

  // What happened to each asset since the last visit, counted once per asset.
  // Null when there is no earlier visit. An asset without both figures is
  // counted as not comparable, never as unchanged.
  function changes(lists, lastVisit) {
    if (lastVisit == null) return null;
    var seen = {}, n = { total: 0, higher: 0, lower: 0, same: 0, lost: 0, back: 0, unknown: 0 };
    (lists || []).forEach(function (l) {
      l.items.forEach(function (it) {
        if (seen[it.asset_id] || (it.lifecycle && it.lifecycle.status === "tombstoned")) return;
        seen[it.asset_id] = true; n.total++;
        var was = it.rating_at_last_visit, is = it.rating;
        if (it.rating_unavailable || !was || (was.value == null && (!is || is.value == null))) n.unknown++;
        else if (!is || is.value == null) n.lost++;
        else if (was.value == null) n.back++;
        else n[is.value > was.value ? "higher" : is.value < was.value ? "lower" : "same"]++;
      });
    });
    return n;
  }
  function changesText(n, lastVisit) {
    var one = function (k, text) { return n[k] ? [n[k] + " " + text] : []; };
    var parts = [].concat(one("higher", "with a higher risk severity"), one("lower", "with a lower risk severity"), one("lost", "no longer scored"), one("back", "scored again"),
      one("same", "unchanged"), one("unknown", "that cannot be compared"));
    var t = typeof lastVisit === "number" ? new Date(lastVisit).toISOString() : String(lastVisit);
    return "Since your last visit (" + t.slice(0, 16).replace("T", " ") + " UTC): " + parts.join(", ") + ".";
  }

  // Items the legacy widget (assets/js/watchlist.js) left in this browser.
  // Read-only: offered for import, never written or removed here.
  function legacyItems(storage) {
    var out = [];
    if (!storage) return out;
    for (var i = 0; i < storage.length; i++) {
      var k = storage.key(i);
      if (!/^defi\.watchlist\./.test(k)) continue;
      try {
        var v = JSON.parse(storage.getItem(k));
        (Array.isArray(v) ? v : (v && v.items) || []).forEach(function (x) { if (x && x.item) out.push({ item: String(x.item), kind: x.kind || null, label: x.label || null }); });
      } catch (e) { /* not JSON: ignore */ }
    }
    return out;
  }

  root.DefiWatchlist = { api: api, sinceText: sinceText, itemView: itemView, changes: changes, changesText: changesText, legacyItems: legacyItems };

  /* ---------------- page ---------------- */
  var doc = root.document;
  var view = doc && doc.getElementById("asset-watchlists");
  var S = root.DefiStatus, A = root.DefiAccess, C = root.DefiCitation;
  if (!view || !S || !A || !C) return;
  var body = doc.getElementById("aw-body"), banners = doc.getElementById("aw-banners");
  var state = null, pendingImport = null;

  function say(msg) { S.announce(view, msg); }
  function errorFor(r, what) {
    if (r.status === 401 || r.status === 402 || r.status === 403 || r.status === 429 || r.status === 503) return A.html(r, { feature: "Asset watchlists" });
    if (r.status === 409) return '<p class="aw-err" role="alert">' + esc(what) + " is already on this list.</p>";
    if (r.status === 404) return '<p class="aw-err" role="alert">That asset or list no longer exists. Reload to see the current lists.</p>';
    return '<p class="aw-err" role="alert">Could not save: ' + esc(what) + ". Nothing was changed. <button type=\"button\" class=\"rs-btn rs-btn--small\" data-retry>Retry</button></p>";
  }

  function nameCell(it, v) {
    var sym = it.symbol && it.symbol !== it.name ? it.symbol : "";
    return (v.tombstoned
      ? esc(it.name) + (sym ? ' <span class="rs-sub">(' + esc(sym) + ")</span>" : "")
      : '<a href="/research/asset/?id=' + esc(it.asset_id) + '">' + esc(it.name) + "</a>" + (sym ? ' <span class="rs-sub">' + esc(sym) + "</span>" : "")) +
      (it.note ? '<span class="rs-sub" data-note>Note: ' + esc(it.note) + "</span>" : "");
  }
  function ratingCell(it, v) {
    var g = it.rating;
    if (v.tombstoned) {
      return '<span data-successor>Retired ' + esc(day(it.lifecycle.date)) + (v.successor ? '. Successor: <a href="/research/asset/?id=' + esc(v.successor.id) + '">' + esc(v.successor.name) + "</a>" : "") + "</span>";
    }
    if (it.rating_unavailable) return "The rating could not be read. Reload to try again.";
    if (!g) return "No rating published";
    return (g.value != null ? '<span class="rs-sev">' + esc(g.value) + '</span><span class="rs-sub" style="display:inline">/100 · ' + esc(BAND[g.band] || g.band) + "</span> " : "") +
      C.html({ subject_type: "asset", asset_id: it.asset_id, snapshot_id: g.snapshot_id, value: g.value, band: g.band, status: g.status, withheld_reason: g.withheld_reason,
        as_of: g.as_of, model_version: g.model_version, horizon: g.horizon, critical_condition: it.critical_condition }, { name: it.name });
  }
  function actionsCell(list, it, v) {
    return '<details class="aw-menu"><summary>Actions<span class="defi-sr-only"> for ' + esc(it.name) + "</span></summary><div class=\"aw-menu__body\">" +
      (v.tombstoned ? "" : '<a href="/research/alerts/rule/?subject_type=asset&amp;subject_id=' + esc(it.asset_id) + '" data-rule>Create a threshold alert</a>') +
      '<button type="button" class="rs-btn rs-btn--small" data-remove="' + esc(it.asset_id) + '" data-list="' + esc(list.list_id) + '" data-name="' + esc(it.name) + '">Remove from ' + esc(list.name) + "</button>" +
      "</div></details><div data-row-msg></div>";
  }
  // Through the shared table (#535). Not sortable: the list keeps the order the API gave.
  function listTable(list) {
    var col = function (key, label, cell, more) { return Object.assign({ key: key, label: label, cell: function (r) { return cell(r.it, r.v); } }, more); };
    return root.DefiTable.html({
      id: "t-" + list.list_id, className: "rs-table aw-table", plain: true, region: false, complete: true,
      caption: { text: list.name + ": rating, change since added, rank, cap and status" },
      rows: list.items.map(function (it) { return { it: it, v: itemView(it) }; }),
      rowAttrs: function (r) { return { "data-item": r.it.asset_id }; },
      columns: [
        col("asset", "Asset", nameCell, { rowHeader: true }),
        col("severity", "Risk severity", ratingCell),
        col("change", "Change", function (it, v) {
          return (v.sinceAdded ? '<span class="rs-sub" data-since="added">' + esc(v.sinceAdded) + "</span>" : "—") +
            (v.sinceVisit ? '<span class="rs-sub" data-since="visit">' + esc(v.sinceVisit) + "</span>" : "");
        }),
        col("rank", "Rank and cap", function (it, v) { return esc(v.rank) + '<span class="rs-sub">' + esc(v.cap) + (v.capAsOf ? ", as of " + esc(day(v.capAsOf)) : "") + "</span>"; }),
        col("status", "Status", function (it, v) {
          return v.flags.length ? v.flags.map(function (f) { return S.badge(f.state, { text: f.text }); }).join(" ") : '<span class="rs-sub" style="display:inline">Current</span>';
        }),
        col("actions", "Actions", function (it, v) { return actionsCell(list, it, v); }),
      ],
    });
  }

  function listSection(list) {
    var h = '<section class="aw-list" data-list-id="' + esc(list.list_id) + '" aria-labelledby="h-' + esc(list.list_id) + '">' +
      '<h2 id="h-' + esc(list.list_id) + '">' + esc(list.name) + ' <span class="rs-sub" style="display:inline">' + list.items.length + " asset" + (list.items.length === 1 ? "" : "s") + "</span></h2>" +
      '<div class="aw-list__tools"><details class="aw-menu"><summary>Rename or delete<span class="defi-sr-only"> ' + esc(list.name) + "</span></summary><div class=\"aw-menu__body\">" +
      '<form data-rename="' + esc(list.list_id) + '"><label for="rn-' + esc(list.list_id) + '">New name</label> <input id="rn-' + esc(list.list_id) + '" name="name" maxlength="60" required value="' + esc(list.name) + '"> <button class="rs-btn rs-btn--small" type="submit">Rename</button></form>' +
      '<button type="button" class="rs-btn rs-btn--small rs-btn--ghost" data-delete-list="' + esc(list.list_id) + '">Delete list</button></div></details><div data-list-msg></div></div>';
    if (!list.items.length) {
      return h + S.block("empty", { title: list.name, detail: "No assets on this list yet. Use Watch on the asset index, an asset page or a comparison to add one.",
        action: { label: "Open the asset index", href: "/research/" } }) + "</section>";
    }
    return h + listTable(list) + "</section>";
  }

  function createForm(atLimit) {
    return '<form class="aw-create" data-create><label for="aw-new">New list name</label> <input id="aw-new" name="name" maxlength="60" required' + (atLimit ? " disabled" : "") +
      '> <button class="rs-btn" type="submit"' + (atLimit ? " disabled" : "") + ">Create list</button><div data-create-msg></div></form>";
  }

  function legacyBanner() {
    var items = legacyItems(root.localStorage);
    if (!items.length) return "";
    return '<div class="rs-historical" data-banner="legacy"><strong>A list saved in this browser was found</strong> (' + items.length + " item" + (items.length === 1 ? "" : "s") +
      ") from the older wallet watchlist. It is not synced. " + (state ? '<button type="button" class="rs-btn rs-btn--small" data-import-preview>Preview an import</button>' : "Sign in to import it.") +
      '<div id="aw-import"></div></div>';
  }

  function render() {
    var q = state.quota;
    banners.innerHTML = legacyBanner();
    var h = A.quotaLine(q, "assets watched across your lists") + A.quotaRefusal(q, (q && q.key) || "asset_watchlist.size", "Asset watchlists");
    if (!state.lists.length) {
      h += S.block("empty", { title: "Asset watchlists", detail: "You have no asset watchlists yet. Create one, then use Watch on any asset." });
    } else {
      var ch = changes(state.lists, state.last_visit_at);
      if (ch && ch.total) h += '<p data-changes>' + esc(changesText(ch, state.last_visit_at)) + "</p>";
      h += state.lists.map(listSection).join("");
    }
    body.innerHTML = h + createForm(false);
  }

  async function load() {
    S.render(body, "loading", { title: "Asset watchlists", view: view });
    var r = await api("GET", "");
    body.removeAttribute("aria-busy");
    if (r.status === 401) {
      state = null;
      banners.innerHTML = legacyBanner();
      body.innerHTML = A.html(r, { feature: "Asset watchlists" }) +
        '<p>Asset watchlists keep the assets you follow, with their ratings, across devices. Nothing is saved until you sign in. <a href="/research/">Browse the asset index</a> without an account.</p>';
      say("Sign in to use asset watchlists.");
      return;
    }
    // Refused, not down: say so, and offer nothing that would change a list.
    if (r.status === 403) {
      state = null;
      banners.innerHTML = "";
      body.innerHTML = A.html(r, { feature: "Asset watchlists" }) + '<p><a href="/research/">Browse the asset index</a></p>';
      say("Asset watchlists: not permitted for this account.");
      return;
    }
    if (!r.ok || !r.body || !Array.isArray(r.body.lists)) {
      state = null;
      banners.innerHTML = "";
      body.innerHTML = S.block("unavailable", { title: "Asset watchlists", missing: r.status === 0 || r.status === 404 ? "The watchlist service is not available yet." : "The watchlist service did not answer (" + r.status + ").",
        rely: "Public research is not affected. Nothing is stored in this browser instead.", action: { label: "Try again", href: root.location.href } });
      say("Asset watchlists unavailable.");
      return;
    }
    state = r.body;
    // The registry may hold no name for an asset: its id is shown then.
    state.lists.forEach(function (l) { l.items.forEach(function (it) { it.name = it.name || it.symbol || it.asset_id; }); });
    render();
    var n = state.lists.reduce(function (a, l) { return a + l.items.length; }, 0);
    say(state.lists.length + " list" + (state.lists.length === 1 ? "" : "s") + ", " + n + " asset" + (n === 1 ? "" : "s") + " loaded.");
  }

  // Run a write; on success reload, on failure show the reason inline with a
  // retry that repeats exactly this request.
  async function write(msgEl, what, method, path, payload, focusSel) {
    msgEl.innerHTML = "";
    var r = await api(method, path, payload);
    if (r.ok) {
      await load();
      say(what + ": done.");
      var f = focusSel && doc.querySelector(focusSel);
      if (f) f.focus();
      return true;
    }
    msgEl.innerHTML = errorFor(r, what);
    var retry = msgEl.querySelector("[data-retry]");
    if (retry) { retry.addEventListener("click", function () { write(msgEl, what, method, path, payload, focusSel); }); retry.focus(); }
    say(what + ": not saved.");
    return false;
  }

  view.addEventListener("submit", function (e) {
    var f = e.target;
    e.preventDefault();
    if (f.hasAttribute("data-create")) {
      var name = f.elements.name.value.trim();
      if (name) write(f.querySelector("[data-create-msg]"), "Create list " + name, "POST", "", { name: name }, "#aw-new");
    } else if (f.hasAttribute("data-rename")) {
      var id = f.getAttribute("data-rename"), nn = f.elements.name.value.trim();
      if (nn) write(f.closest(".aw-list").querySelector("[data-list-msg]"), "Rename to " + nn, "PATCH", "/" + encodeURIComponent(id), { name: nn }, '[data-list-id="' + id + '"] h2');
    }
  });

  view.addEventListener("click", function (e) {
    var t = e.target.closest("button");
    if (!t) return;
    if (t.hasAttribute("data-remove")) {
      var row = t.closest("tr");
      write(row.querySelector("[data-row-msg]"), "Remove " + t.getAttribute("data-name"), "DELETE",
        "/" + encodeURIComponent(t.getAttribute("data-list")) + "/items/" + encodeURIComponent(t.getAttribute("data-remove")), null, '[data-list-id="' + t.getAttribute("data-list") + '"] h2');
    } else if (t.hasAttribute("data-delete-list")) {
      // Two steps, no dialog: the first press asks, the second deletes.
      if (t.getAttribute("data-confirm") !== "1") {
        t.setAttribute("data-confirm", "1");
        t.textContent = "Press again to delete this list and its items";
        say("Press again to delete the list.");
        return;
      }
      write(t.closest(".aw-list").querySelector("[data-list-msg]"), "Delete list", "DELETE", "/" + encodeURIComponent(t.getAttribute("data-delete-list")), null, "#aw-new");
    } else if (t.hasAttribute("data-import-preview")) {
      preview();
    } else if (t.hasAttribute("data-import-confirm")) {
      confirmImport(t);
    }
  });

  async function preview() {
    var box = doc.getElementById("aw-import");
    pendingImport = legacyItems(root.localStorage);
    var r = await api("POST", "/import", { source: "local", items: pendingImport, dry_run: true });
    if (!r.ok) { box.innerHTML = errorFor(r, "Import preview"); say("Import preview unavailable."); return; }
    var p = r.body, lists = state.lists;
    box.innerHTML = '<section aria-labelledby="aw-imp-h" data-import><h2 id="aw-imp-h">Import preview</h2><p>Nothing is imported until you confirm.</p>' +
      "<h3>Can be imported (" + p.imported.length + ")</h3><ul>" + p.imported.map(function (x) { return "<li data-importable>" + esc(x.source_item) + " → " + esc(x.name) + " (" + esc(x.symbol) + ")</li>"; }).join("") + "</ul>" +
      "<h3>Could not be matched (" + p.unmatched.length + ")</h3><ul>" + p.unmatched.map(function (x) { return "<li data-unmatched>" + esc(x.source_item) + ": " + esc(UNMATCHED[x.reason] || x.reason) + (x.detail ? ". " + esc(x.detail) : "") + "</li>"; }).join("") + "</ul>" +
      (p.imported.length && lists.length ? '<p><label for="aw-imp-list">Import into</label> <select id="aw-imp-list">' + lists.map(function (l) { return '<option value="' + esc(l.list_id) + '">' + esc(l.name) + "</option>"; }).join("") +
        '</select> <button type="button" class="rs-btn" data-import-confirm>Import ' + p.imported.length + " item" + (p.imported.length === 1 ? "" : "s") + "</button></p>" :
        p.imported.length ? "<p>Create a list first, then import.</p>" : "") + '<div data-import-msg></div></section>';
    var h = doc.getElementById("aw-imp-h"); h.tabIndex = -1; h.focus();
    say("Import preview: " + p.imported.length + " can be imported, " + p.unmatched.length + " could not be matched.");
  }
  async function confirmImport(btn) {
    var list = doc.getElementById("aw-imp-list").value;
    await write(btn.closest("[data-import]").querySelector("[data-import-msg]"), "Import", "POST", "/import", { source: "local", items: pendingImport, dry_run: false, list_id: list },
      '[data-list-id="' + list + '"] h2');
  }

  load();
})(typeof window !== "undefined" ? window : globalThis);
