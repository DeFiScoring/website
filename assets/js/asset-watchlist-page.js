/* DeFi Scoring – asset-watchlist-page.js: the page at /research/watchlists/.
 * What a row shows and the request are in asset-watchlist.js, which the Watch
 * button on the other research pages needs too; this half loads only here.
 */
(function (root) {
  "use strict";

  var W = root.DefiWatchlist, BAND = W.BAND, api = W.api, itemView = W.itemView, legacyItems = W.legacyItems;
  var UNMATCHED = { ambiguous: "More than one asset matches", unknown_asset: "Not in the dataset", unsupported_kind: "Not an asset" };
  function esc(s) { return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }
  function day(iso) { return iso ? String(iso).slice(0, 10) : "date not recorded"; }
  // ---- the "since your last visit" summary (#719, #226) ----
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

  root.DefiWatchlistChanges = { changes: changes, changesText: changesText };

  var doc = root.document;
  var view = doc && doc.getElementById("asset-watchlists");
  var S = root.DefiStatus, A = root.DefiAccess, C = root.DefiCitation;
  if (!view || !S || !A || !C) return;
  var body = doc.getElementById("aw-body"), banners = doc.getElementById("aw-banners");
  var state = null, pendingImport = null;

  function say(msg) { S.announce(view, msg); }
  function errorFor(r, what, payload) {
    if (r.status === 401 || r.status === 402 || r.status === 403 || r.status === 429 || r.status === 503) return A.html(r, { feature: "Asset watchlists" });
    if (r.status === 409 && r.body.error === "duplicate" && payload && payload.name) return '<p class="aw-err" role="alert">You already have a list called “' + esc(payload.name) + "”. Nothing was changed. Choose another name.</p>";
    if (r.status === 404) return '<p class="aw-err" role="alert">That asset or list no longer exists. Reload to see the current lists.</p>';
    return '<p class="aw-err" role="alert">Could not save: ' + esc(what) + ". Nothing was changed. <button type=\"button\" class=\"rs-btn rs-btn--small\" data-retry>Retry</button></p>";
  }

  function nameCell(it, v) {
    return (v.tombstoned
      ? esc(v.name) + (v.symbol ? ' <span class="rs-sub">(' + esc(v.symbol) + ")</span>" : "")
      : '<a href="/research/asset/?id=' + esc(it.asset_id) + '">' + esc(v.name) + "</a>" + (v.symbol ? ' <span class="rs-sub">' + esc(v.symbol) + "</span>" : "")) +
      (it.note ? '<span class="rs-sub" data-note>Note: ' + esc(it.note) + "</span>" : "");
  }
  function ratingCell(it, v) {
    var g = it.rating;
    if (v.tombstoned) {
      return '<span data-successor>Retired ' + esc(day(it.lifecycle.date)) + (v.successor ? '. Successor: <a href="/research/asset/?id=' + esc(v.successor.id) + '">' + esc(v.successor.name) + "</a>" : "") + "</span>";
    }
    if (it.rating_unavailable || g === undefined) return "The rating could not be loaded. Reload to try again.";
    if (!g) return "No rating published";
    if (g.withheld_reason === "model_withdrawn") return "Model version withdrawn, no rating in force";
    return (g.value != null ? '<span class="rs-sev">' + esc(g.value) + '</span><span class="rs-sub" style="display:inline">/100 · ' + esc(BAND[g.band] || g.band) + "</span> " : "") +
      C.html({ subject_type: "asset", asset_id: it.asset_id, snapshot_id: g.snapshot_id, value: g.value, band: g.band, status: g.status, withheld_reason: g.withheld_reason,
        as_of: g.as_of, model_version: g.model_version, horizon: g.horizon, critical_condition: it.critical_condition }, { name: v.name });
  }
  function actionsCell(list, it, v) {
    return '<details class="aw-menu"><summary>Actions<span class="defi-sr-only"> for ' + esc(v.name) + "</span></summary><div class=\"aw-menu__body\">" +
      (v.tombstoned ? "" : '<a href="/research/alerts/rule/?subject_type=asset&amp;subject_id=' + esc(it.asset_id) + '" data-rule>Create a threshold alert</a>') +
      '<button type="button" class="rs-btn rs-btn--small" data-remove="' + esc(it.asset_id) + '" data-list="' + esc(list.list_id) + '" data-name="' + esc(v.name) + '">Remove from ' + esc(list.name) + "</button>" +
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
          if (v.sinceBoth) return '<span class="rs-sub" data-since="both">' + esc(v.sinceBoth) + "</span>";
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
      // Not served yet (404) is not an outage: trying again would not help.
      var gone = r.status === 404;
      body.innerHTML = S.block("unavailable", { title: "Asset watchlists", detail: gone ? "Asset watchlists are not available yet." : undefined, missing: gone ? undefined : r.ok ? "The watchlist service answered without your lists." : "The watchlist service did not answer.",
        rely: "Public research is not affected. Nothing is stored in this browser instead.", action: gone ? { label: "Open the asset index", href: "/research/" } : { label: "Try again", href: root.location.href } });
      say(gone ? "Asset watchlists are not available yet." : "Asset watchlists unavailable.");
      return;
    }
    state = r.body;
    render();
    var n = state.lists.reduce(function (a, l) { return a + l.items.length; }, 0);
    say(state.lists.length + " list" + (state.lists.length === 1 ? "" : "s") + ", " + n + " asset" + (n === 1 ? "" : "s") + " loaded.");
  }

  // Run a write; on success reload, on failure show the reason inline with a
  // retry that repeats exactly this request. The button that started it takes
  // no second press until the answer is there; aria-disabled keeps its focus.
  async function write(btn, msgEl, what, method, path, payload, focusSel) {
    if (btn.getAttribute("aria-disabled") === "true") return false;
    btn.setAttribute("aria-disabled", "true");
    try { return await send(btn, msgEl, what, method, path, payload, focusSel); } finally {
      btn.removeAttribute("aria-disabled");
      if (btn.hasAttribute("data-delete-list")) { btn.removeAttribute("data-confirm"); btn.textContent = "Delete list"; }
    }
  }
  async function send(btn, msgEl, what, method, path, payload, focusSel) {
    msgEl.innerHTML = "";
    var r = await api(method, path, payload);
    // Already gone is what was asked for, unless the service itself is not there.
    if (r.status === 404 && method === "DELETE") { var left = await api("GET", ""); if (left.ok && left.body && Array.isArray(left.body.lists)) r = left; }
    if (r.ok) {
      await load();
      say(what + ": done.");
      var f = focusSel && doc.querySelector(focusSel);
      if (f) f.focus();
      return true;
    }
    if (r.status === 0 || r.status >= 500) {
      // No answer is not a no: the lists tell.
      var now = await api("GET", ""), known = now.ok && now.body && Array.isArray(now.body.lists);
      if (known && JSON.stringify(now.body.lists) !== JSON.stringify(state.lists)) {
        state = now.body; render();
        banners.insertAdjacentHTML("beforeend", '<div class="rs-historical" data-banner="unsure" role="status" tabindex="-1"><strong>No answer arrived for “' + esc(what) + "”.</strong> The lists below are what is stored now.</div>");
        banners.lastChild.focus(); say("No answer arrived. The lists shown are what is stored now.");
        return true;
      }
      if (!known) {
        msgEl.innerHTML = '<p class="aw-err" role="alert">No answer arrived, so we cannot tell whether this was saved: ' + esc(what) + ". Load this page again to see your lists.</p>";
        say("We cannot tell whether this was saved."); return false;
      }
    }
    msgEl.innerHTML = errorFor(r, what, payload);
    var retry = msgEl.querySelector("[data-retry]");
    if (retry) { retry.addEventListener("click", function () { write(btn, msgEl, what, method, path, payload, focusSel); }); retry.focus(); }
    // Another name goes into the field, wherever the focus was.
    else if (r.status === 409 && btn.form) btn.form.elements.name.focus();
    say(what + ": not saved.");
    return false;
  }

  view.addEventListener("submit", function (e) {
    var f = e.target, btn = f.querySelector('[type="submit"]');
    e.preventDefault();
    if (f.hasAttribute("data-create")) {
      var name = f.elements.name.value.trim();
      if (name) write(btn, f.querySelector("[data-create-msg]"), "Create list " + name, "POST", "", { name: name }, "#aw-new");
    } else if (f.hasAttribute("data-rename")) {
      var id = f.getAttribute("data-rename"), nn = f.elements.name.value.trim();
      if (nn) write(btn, f.closest(".aw-list").querySelector("[data-list-msg]"), "Rename to " + nn, "PATCH", "/" + encodeURIComponent(id), { name: nn }, '[data-list-id="' + id + '"] h2');
    }
  });

  view.addEventListener("click", function (e) {
    var t = e.target.closest("button");
    if (!t) return;
    if (t.hasAttribute("data-remove")) {
      var row = t.closest("tr");
      write(t, row.querySelector("[data-row-msg]"), "Remove " + t.getAttribute("data-name"), "DELETE",
        "/" + encodeURIComponent(t.getAttribute("data-list")) + "/items/" + encodeURIComponent(t.getAttribute("data-remove")), null, '[data-list-id="' + t.getAttribute("data-list") + '"] h2');
    } else if (t.hasAttribute("data-delete-list")) {
      // Two steps, no dialog: the first press asks, the second deletes. The
      // second click of a double-click is not an answer to the question.
      if (e.detail > 1 && t.getAttribute("data-confirm") === "1") return;
      if (t.getAttribute("data-confirm") !== "1") {
        t.setAttribute("data-confirm", "1");
        t.textContent = "Press again to delete this list and its items";
        say("Press again to delete the list.");
        return;
      }
      if (t.getAttribute("aria-disabled") !== "true") { t.textContent = "Deleting…"; say("Deleting the list."); }
      write(t, t.closest(".aw-list").querySelector("[data-list-msg]"), "Delete list", "DELETE", "/" + encodeURIComponent(t.getAttribute("data-delete-list")), null, "#aw-new");
    } else if (t.hasAttribute("data-import-preview")) {
      preview();
    } else if (t.hasAttribute("data-import-confirm")) {
      confirmImport(t);
    }
  });

  // A held Enter key must not run through both steps.
  view.addEventListener("keydown", function (e) { if (e.repeat && e.key !== "Tab" && e.target.closest("[data-delete-list]")) e.preventDefault(); });

  async function preview() {
    var box = doc.getElementById("aw-import");
    pendingImport = legacyItems(root.localStorage);
    var r = await api("POST", "/import", { source: "local", items: pendingImport, dry_run: true });
    if (!r.ok) { box.innerHTML = errorFor(r, "Import preview"); say("Import preview unavailable."); return; }
    var p = r.body, lists = state.lists;
    box.innerHTML = '<section aria-labelledby="aw-imp-h" data-import><h2 id="aw-imp-h">Import preview</h2><p>Nothing is imported until you confirm.</p>' +
      "<h3>Can be imported (" + p.imported.length + ")</h3><ul>" + p.imported.map(function (x) { return '<li data-importable><label><input type="checkbox" checked value="' + esc(x.asset_id) + '"> ' + esc(x.source_item) + " → " + esc(x.name || x.symbol || x.asset_id) + (x.name && x.symbol ? " (" + esc(x.symbol) + ")" : "") + "</label></li>"; }).join("") + "</ul>" +
      "<h3>Could not be matched (" + p.unmatched.length + ")</h3><ul>" + p.unmatched.map(function (x) { return "<li data-unmatched>" + esc(x.source_item) + ": " + esc(UNMATCHED[x.reason] || x.reason) + (x.detail ? ". " + esc(x.detail) : "") + "</li>"; }).join("") + "</ul>" +
      (p.imported.length && lists.length ? '<p><label for="aw-imp-list">Import into</label> <select id="aw-imp-list">' + lists.map(function (l) { return '<option value="' + esc(l.list_id) + '">' + esc(l.name) + "</option>"; }).join("") +
        '</select> <button type="button" class="rs-btn" data-import-confirm>Import</button></p><p class="rs-sub" data-import-note></p>' :
        p.imported.length ? "<p>Create a list first, then import.</p>" : "") + '<div data-import-msg></div></section>';
    matched = p.imported;
    importCount();
    var h = doc.getElementById("aw-imp-h"); h.tabIndex = -1; h.focus();
    say("Import preview: " + p.imported.length + " can be imported, " + p.unmatched.length + " could not be matched.");
  }
  // What the import adds to the chosen list, and whether the plan has room for it.
  var matched = [];
  function chosen() { return [].map.call(doc.querySelectorAll("[data-importable] input:checked"), function (c) { return c.value; }); }
  function importCount() {
    var sel = doc.getElementById("aw-imp-list"), btn = view.querySelector("[data-import-confirm]");
    if (!sel || !btn) return;
    var list = state.lists.filter(function (l) { return l.list_id === sel.value; })[0], q = state.quota || {};
    var on = function (id) { return list.items.some(function (i) { return i.asset_id === id; }); };
    var there = matched.filter(function (x) { return on(x.asset_id); }).length, n = chosen().filter(function (id) { return !on(id); }).length, left = q.limit == null ? n : Math.max(0, q.limit - q.used);
    btn.textContent = "Import " + n + " item" + (n === 1 ? "" : "s");
    btn.disabled = !n || n > left;
    view.querySelector("[data-import-note]").textContent = (there ? there + (there === 1 ? " is" : " are") + " on this list already. " : "") + (n > left ? "Your plan has room for " + left + " more: untick " + (n - left) + "." : "");
  }
  view.addEventListener("change", function (e) { if (e.target.id === "aw-imp-list" || e.target.closest("[data-importable]")) importCount(); });
  async function confirmImport(btn) {
    var list = doc.getElementById("aw-imp-list").value, ids = chosen();
    pendingImport = pendingImport.filter(function (x) { return matched.some(function (m) { return m.source_item === x.item && ids.indexOf(m.asset_id) >= 0; }); });
    await write(btn, btn.closest("[data-import]").querySelector("[data-import-msg]"), "Import", "POST", "/import", { source: "local", items: pendingImport, dry_run: false, list_id: list },
      '[data-list-id="' + list + '"] h2');
  }

  load();
})(typeof window !== "undefined" ? window : globalThis);
