/* DeFi Scoring – views-list.js
 *
 * All saved views at /research/views/ (#233): open, rename, duplicate,
 * delete (two presses), set the default per screen, and for live views the
 * "what changed since I last opened it" count from
 * GET /api/v1/views/{id}/changes (computed by the server from snapshots).
 * Pinned views say which snapshot; one whose snapshot is no longer kept says
 * so and offers the nearest kept one, never a silent substitute.
 */
(function (root) {
  "use strict";
  var doc = root.document, view = doc && doc.getElementById("saved-views");
  var S = root.DefiStatus, A = root.DefiAccess, VS = root.DefiViewState;
  if (!view || !S || !A || !VS) return;
  var body = doc.getElementById("sv-body");
  var KIND = { index: "Asset index", compare: "Comparison", watchlist: "Asset watchlist", portfolio: "Portfolio", portfolio_exposure: "Portfolio exposure", concentration: "Concentration", incident_queue: "Incident queue" };
  function esc(s) { return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }
  function say(m) { S.announce(view, m); }
  async function api(method, path, b) {
    try {
      var res = await root.fetch((root.DEFI_API_BASE || "").replace(/\/$/, "") + "/api/v1/views" + path, { method: method, credentials: "include",
        headers: b ? { "content-type": "application/json" } : {}, body: b ? JSON.stringify(b) : undefined });
      var j = null; try { j = await res.json(); } catch (e) { j = null; }
      if (!j && res.ok && res.status !== 204) throw new Error("unreadable answer");
      return { ok: res.ok, status: res.status, body: j || {} };
    } catch (e) { return { ok: false, status: 0, body: { error: "network" } }; }
  }
  var state = null;

  function openHref(v) {
    if (!VS.SCHEMAS[v.kind]) return null;
    var o = VS.open(v.kind, v);
    if (!o.href) return null;
    return o.href + (o.href.indexOf("?") >= 0 ? "&" : "?") + "view=" + encodeURIComponent(v.id);
  }
  function mode(v) {
    if (v.pin_mode !== "pinned") return "Live";
    var schema = VS.SCHEMAS[v.kind];
    var opened = schema && VS.open(v.kind, v);
    if (v.retained === false && schema?.pin) {
      var live = VS.open(v.kind, Object.assign({}, v, { pin_mode: "live" })).href;
      return S.badge("unavailable", { text: "Pinned run no longer kept" }) +
        (live ? ' <a data-latest href="' + esc(live) + '">Open current portfolio analysis</a>' : "");
    }
    if (v.retained === false) {
      var near = v.nearest_retained_as_of && VS.SCHEMAS[v.kind] ? VS.href(v.kind, Object.assign({}, VS.open(v.kind, v).params, { as_of: v.nearest_retained_as_of })) + "&view=" + encodeURIComponent(v.id) : null;
      var latest = !near && VS.SCHEMAS[v.kind] ? (function () { var p = Object.assign({}, VS.open(v.kind, v).params); delete p.as_of; return VS.href(v.kind, p) + (VS.href(v.kind, p).indexOf("?") >= 0 ? "&" : "?") + "view=" + encodeURIComponent(v.id); })() : null;
      return S.badge("unavailable", { text: "Snapshot " + v.pinned_as_of + " no longer kept" }) + (near ? ' <a href="' + esc(near) + '" data-nearest>Open the nearest kept snapshot, ' + esc(v.nearest_retained_as_of) + "</a>"
        : latest ? ' <a href="' + esc(latest) + '" data-latest>Open the same filters on the latest snapshot</a>' : "");
    }
    if (opened && !opened.href) {
      return S.badge("unavailable", { text: opened.notes[opened.notes.length - 1] || "Pinned data unavailable" });
    }
    return "Pinned to " + esc(schema?.pin ? opened?.params[schema.pin.key] : v.pinned_as_of);
  }
  function actions(v) {
    return '<details class="aw-menu"><summary>Actions<span class="defi-sr-only"> for ' + esc(v.name) + '</span></summary><div class="aw-menu__body">' +
      '<form data-rename="' + esc(v.id) + '"><label for="sv-rn-' + esc(v.id) + '">New name</label> <input id="sv-rn-' + esc(v.id) + '" name="name" maxlength="60" required value="' + esc(v.name) + '"> <button class="rs-btn rs-btn--small" type="submit">Rename</button></form>' +
      '<button type="button" class="rs-btn rs-btn--small" data-duplicate="' + esc(v.id) + '">Duplicate</button>' +
      '<button type="button" class="rs-btn rs-btn--small rs-btn--ghost" data-delete-view="' + esc(v.id) + '">Delete</button></div></details><div data-row-msg></div>';
  }
  // Through the shared table (#535), in the order the API gave.
  function table(views) {
    return root.DefiTable.html({
      id: "sv-table", className: "rs-table sv-table", plain: true, region: false, complete: true, caption: { text: "Your saved views" }, rows: views,
      rowAttrs: function (v) { return { "data-view-id": v.id }; },
      columns: [
        { key: "name", label: "Name", rowHeader: true, cell: function (v) {
          var href = v.pin_mode === "pinned" && v.retained === false ? null : openHref(v);
          return href ? '<a href="' + esc(href) + '">' + esc(v.name) + "</a>" : esc(v.name);
        } },
        { key: "kind", label: "Screen", cell: function (v) { return esc(KIND[v.kind] || v.kind); } },
        { key: "mode", label: "Mode", cell: mode },
        { key: "changes", label: "Changed since last opened", dataLabel: "Changed", attrs: { "data-changes": "" }, cell: function (v) {
          return v.pin_mode === "live" ? '<span class="rs-sub">Checking…</span>' : '<span class="rs-sub">Pinned: does not change</span>';
        } },
        { key: "default", label: "Default", cell: function (v) {
          var kind = esc((KIND[v.kind] || v.kind).toLowerCase());
          return v.is_default ? "<strong data-default>Default for " + kind + "</strong>"
            : '<button type="button" class="rs-btn rs-btn--small" data-set-default="' + esc(v.id) + '">Make default<span class="defi-sr-only"> for ' + kind + ": " + esc(v.name) + "</span></button>";
        } },
        { key: "actions", label: "Actions", cell: actions },
      ],
    });
  }

  async function changes() {
    var live = state.views.filter(function (v) { return v.pin_mode === "live"; });
    await Promise.all(live.map(async function (v) {
      var cell = view.querySelector('[data-view-id="' + v.id + '"] [data-changes]');
      var r = await api("GET", "/" + encodeURIComponent(v.id) + "/changes");
      if (!cell) return;
      if (!r.ok) { cell.innerHTML = '<span class="rs-sub">Change count unavailable</span>'; return; }
      var b = r.body;
      cell.innerHTML = b.changed_rows ? '<span class="vw-badge" data-changed="' + esc(b.changed_rows) + '">' + esc(b.changed_rows) + " row" + (b.changed_rows === 1 ? "" : "s") + " changed</span>" +
        '<span class="rs-sub">band or status, snapshot ' + esc(b.snapshot_from) + " → " + esc(b.snapshot_to) + "</span>"
        : '<span class="rs-sub" data-changed="0">No change since ' + esc(String(b.since || "").slice(0, 10)) + "</span>";
      if ((b.filters_not_applied || []).indexOf("q") >= 0) cell.innerHTML += '<span class="rs-sub" data-unfiltered>Counted without this view’s text search</span>';
    }));
  }

  async function load(focusSel) {
    S.render(body, "loading", { title: "Saved views", view: view });
    var r = await api("GET", "");
    body.removeAttribute("aria-busy");
    if (r.status === 401) {
      body.innerHTML = A.html(r, { feature: "Saved views" }).replace("Sign in to use this", "Sign in to save views") +
        "<p>Public screens are already shareable: copy the address of the asset index or a comparison and it opens the same filters for anyone.</p>";
      say("Sign in to see saved views.");
      return;
    }
    if (r.status === 403) {
      body.innerHTML = A.html(r, { feature: "Saved views" }) +
        "<p>Public screens are still shareable: copy the address of the asset index or a comparison.</p>";
      say("Saved views: not permitted for this account.");
      return;
    }
    if (!r.ok || !Array.isArray(r.body.views)) {
      // Not served yet (404) is not an outage: trying again would not help.
      var gone = r.status === 404;
      body.innerHTML = S.block("unavailable", { title: "Saved views", detail: gone ? "Saved views are not available yet." : undefined, missing: gone ? undefined : "The saved-views service is not available right now.", rely: "Screen links still open the same filters.",
        action: gone ? { label: "Open the asset index", href: "/research/" } : { label: "Try again", href: root.location.href } });
      say(gone ? "Saved views are not available yet." : "Saved views unavailable.");
      return;
    }
    state = r.body;
    var q = state.quota;
    var h = A.quotaLine(q, "saved views") + A.quotaRefusal(q, "saved_views.count", "Saved views");
    if (!state.views.length) {
      body.innerHTML = h + S.block("empty", { title: "Saved views", detail: "No saved views yet. Use the Views menu on the asset index or a comparison to save one.", action: { label: "Open the asset index", href: "/research/" } });
      say("No saved views.");
      return;
    }
    body.innerHTML = h + table(state.views);
    say(state.views.length + " saved view" + (state.views.length === 1 ? "" : "s") + ".");
    if (focusSel) { var f = view.querySelector(focusSel); if (f) { if (!f.matches("a,button,input")) f.tabIndex = -1; f.focus(); } }
    changes();
  }

  // The button that started it takes no second press until the answer is there;
  // aria-disabled keeps its focus.
  async function write(btn, msgEl, what, method, path, b, focusSel) {
    if (btn.getAttribute("aria-disabled") === "true") return;
    btn.setAttribute("aria-disabled", "true");
    try { await send(msgEl, what, method, path, b, focusSel); } finally {
      btn.removeAttribute("aria-disabled");
      if (btn.hasAttribute("data-delete-view")) { btn.removeAttribute("data-confirm"); btn.textContent = "Delete"; }
    }
  }
  async function send(msgEl, what, method, path, b, focusSel) {
    var r = await api(method, path, b);
    // Already gone is what was asked for, unless the service itself is not there.
    if (r.status === 404 && method === "DELETE") { var left = await api("GET", ""); if (left.ok && Array.isArray(left.body.views)) r = left; }
    if (r.ok) { await load(focusSel); say(what + ": done."); return; }
    if (r.status === 0 || r.status >= 500) {
      var now = await api("GET", "");
      if (now.ok && Array.isArray(now.body.views)) { await load("caption"); body.insertAdjacentHTML("afterbegin", '<div class="rs-historical" data-banner="unsure" role="status"><strong>No answer arrived for “' + esc(what) + "”.</strong> The views below are what is stored now.</div>"); say("No answer arrived. The views shown are what is stored now."); return; }
      msgEl.innerHTML = '<p class="aw-err" role="alert">No answer arrived, so we cannot tell whether this was saved. Load this page again to see your views.</p>'; say("We cannot tell whether this was saved."); return;
    }
    msgEl.innerHTML = r.status === 409 ? '<p class="aw-err" role="alert">That name is already used for this screen.</p>'
      : r.status === 401 || r.status === 402 || r.status === 403 || r.status === 429 ? A.html(r, { feature: "Saved views" })
      : '<p class="aw-err" role="alert">' + esc(what) + " failed. Nothing was changed.</p>";
    say(what + ": not saved.");
  }

  view.addEventListener("submit", function (e) {
    e.preventDefault();
    var f = e.target, id = f.getAttribute("data-rename"), n = f.elements.name.value.trim();
    if (id && n) write(f.querySelector('[type="submit"]'), f.closest("tr").querySelector("[data-row-msg]"), "Rename", "PATCH", "/" + encodeURIComponent(id), { name: n }, '[data-view-id="' + id + '"] th');
  });
  view.addEventListener("click", function (e) {
    var t = e.target.closest("button");
    if (!t) return;
    var msg = t.closest("tr") && t.closest("tr").querySelector("[data-row-msg]");
    if (t.hasAttribute("data-set-default")) {
      var id = t.getAttribute("data-set-default");
      write(t, msg, "Set default", "PATCH", "/" + encodeURIComponent(id), { is_default: true }, '[data-view-id="' + id + '"] [data-default]');
    } else if (t.hasAttribute("data-duplicate")) {
      var v = state.views.find(function (x) { return x.id === t.getAttribute("data-duplicate"); });
      // A portfolio is pinned by its stored run; the run has its own date.
      var pin = v.pin_mode === "pinned" && VS.SCHEMAS[v.kind] && VS.SCHEMAS[v.kind].pin, params = Object.assign({}, v.params);
      if (pin) params[pin.key] = v[pin.stored];
      write(t, msg, "Duplicate", "POST", "", { kind: v.kind, name: v.name + " (copy)", params: params, params_schema_version: v.params_schema_version, pin_mode: v.pin_mode, as_of: pin ? null : v.pinned_as_of || null }, "caption");
    } else if (t.hasAttribute("data-delete-view")) {
      // The second click of a double-click is not an answer to the question.
      if (e.detail > 1 && t.getAttribute("data-confirm") === "1") return;
      if (t.getAttribute("data-confirm") !== "1") { t.setAttribute("data-confirm", "1"); t.textContent = "Press again to delete"; say("Press again to delete the view."); return; }
      if (t.getAttribute("aria-disabled") !== "true") { t.textContent = "Deleting…"; say("Deleting the view."); }
      write(t, msg, "Delete", "DELETE", "/" + encodeURIComponent(t.getAttribute("data-delete-view")), null, "caption");
    }
  });
  // A held Enter key must not run through both steps.
  view.addEventListener("keydown", function (e) { if (e.repeat && e.key !== "Tab" && e.target.closest("[data-delete-view]")) e.preventDefault(); });
  load();
})(typeof window !== "undefined" ? window : globalThis);
