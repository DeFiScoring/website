/* DeFi Scoring – views-menu.js
 *
 * The "Views" menu on the asset index, compare and portfolio screens (#233). A
 * <details> in the screen header: saved views for this screen, "Save current
 * view" (live or pinned to the snapshot on screen), and "Copy link", which
 * works without an account because the URL is the view.
 *
 * Contract (#233): GET /api/v1/views?kind=, POST /api/v1/views. Session
 * cookie only. Nothing is stored in the browser: the applied view travels in
 * the URL as ?view=<id>, which the screens keep while filters change, so the
 * menu can mark the view "modified".
 *
 * On entry with no parameters at all, the user's default view for the screen
 * (if any) is applied by replacing the URL, and the screen says so.
 *
 *   DefiViewsMenu.mount(viewEl, { kind, slot })
 * A portfolio is pinned to one stored run, not a date: the page puts the run
 * it shows in data-run and its date in data-as-of.
 * Needs DefiViewState, DefiStatus, DefiAccess.
 */
(function (root) {
  "use strict";
  var VS = root.DefiViewState, S = root.DefiStatus, A = root.DefiAccess;
  function esc(s) { return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }
  var KIND = { index: "asset index", compare: "comparison", portfolio: "portfolio" };
  function byRun(kind) { return !!(VS.SCHEMAS[kind].pin); }
  function pinWord(kind) { return byRun(kind) ? "stored run" : "snapshot"; }
  // The same filters without the pin.
  function unpin(kind, params) { var p = Object.assign({}, params); delete p.as_of; if (byRun(kind)) delete p[VS.SCHEMAS[kind].pin.key]; return p; }

  async function api(method, path, body) {
    try {
      var res = await root.fetch((root.DEFI_API_BASE || "").replace(/\/$/, "") + "/api/v1/views" + path, { method: method, credentials: "include",
        headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
      var j = null;
      try { j = await res.json(); } catch (e) { j = null; }
      if (!j && res.ok && res.status !== 204) throw new Error("unreadable answer");
      return { ok: res.ok, status: res.status, body: j || {} };
    } catch (e) { return { ok: false, status: 0, body: { error: "network" } }; }
  }
  function withView(h, id) { return h + (h.indexOf("?") >= 0 ? "&" : "?") + "view=" + encodeURIComponent(id); }
  function currentParams(kind) { return VS.fromSearch(kind, root.location.search); }
  function pinLabel(kind, v) {
    if (v.pin_mode !== "pinned") return "Live";
    return v.retained === false ? "Pinned " + pinWord(kind) + " " + v.pinned_as_of + " no longer kept" : "Pinned to " + v.pinned_as_of;
  }

  function mount(view, opts) {
    var kind = opts.kind, slot = opts.slot;
    if (!view || !slot || !VS || !S || !A) return;
    var params = currentParams(kind), viewId = params.view || null, cache = null;
    slot.innerHTML = '<details class="vw-menu" data-views="' + esc(kind) + '"><summary>Views<span data-vw-applied></span></summary><div class="vw-menu__body"></div></details><div data-vw-banner></div>';
    var det = slot.querySelector(".vw-menu"), box = det.querySelector(".vw-menu__body"), banner = slot.querySelector("[data-vw-banner]");
    var say = function (m) { S.announce(view, m); };

    async function list() {
      if (cache) return cache;
      cache = await api("GET", "?kind=" + encodeURIComponent(kind));
      return cache;
    }

    function copyBlock() {
      return '<p><button type="button" class="rs-btn rs-btn--small" data-vw-copy>Copy link to this ' + esc(KIND[kind]) + '</button> <span data-vw-copied role="status"></span></p>';
    }

    // Announce after the screen's own load message, and carry it, so neither
    // replaces the other in the single live region.
    function afterLoad(fn) {
      var t0 = Date.now();
      (function wait() {
        var busy = view.querySelector('[aria-busy="true"], [data-state="loading"]');
        if (busy && Date.now() - t0 < 10000) return setTimeout(wait, 50);
        // That message is written on an animation frame, which can be late: wait for a frame, not only a time.
        requestAnimationFrame(function () { setTimeout(function () { var lr = view.querySelector("[data-defi-live]"); fn(lr ? lr.textContent.trim() : ""); }, 60); });
      })();
    }

    function render(r) {
      if (r.status === 401) return A.html(r, { feature: "Saving views" }).replace("Sign in to use this", "Sign in to save views") + copyBlock();
      if (!r.ok || !Array.isArray(r.body.views)) return '<p class="rs-sub" data-vw-state="unavailable">Saved views are not available ' + (r.status === 404 ? "yet" : "right now") + '. The link below still opens exactly this screen.</p>' + copyBlock();
      var views = r.body.views, q = r.body.quota;
      var asOf = byRun(kind) && !view.dataset.run ? "" : view.dataset.asOf || "";
      var h = views.length ? '<ul class="vw-list">' + views.map(function (v) {
        return '<li><button type="button" class="vw-open" data-vw-open="' + esc(v.id) + '"' + (v.id === viewId ? ' aria-current="true"' : "") + ">" + esc(v.name) + "</button> " +
          '<span class="rs-sub" style="display:inline">' + esc(pinLabel(kind, v)) + (v.is_default ? " · default" : "") + "</span></li>";
      }).join("") + "</ul>" : '<p class="rs-sub" data-vw-empty>No saved views for the ' + esc(KIND[kind]) + " yet.</p>";
      h += '<div data-vw-notice></div>';
      var refusal = A.quotaRefusal(q, "saved_views.count", "Saved views");
      h += refusal ? refusal
        : '<form data-vw-save><fieldset><legend>Save current view</legend><label for="vw-name-' + kind + '">Name</label> <input id="vw-name-' + kind + '" name="name" maxlength="60" required>' +
          '<div class="vw-pin"><label><input type="radio" name="pin" value="live" checked> Live: always the latest ' + (byRun(kind) ? "data" : "snapshot") + '</label>' +
          '<label><input type="radio" name="pin" value="pinned"' + (asOf ? "" : " disabled") + "> " + (byRun(kind) && !asOf ? "Pinned: open a stored run first" : "Pinned to the " + pinWord(kind) + " of " + esc(asOf || "(loading)")) + "</label></div>" +
          '<button type="submit" class="rs-btn rs-btn--small">Save view</button></fieldset><div data-vw-msg></div></form>';
      return h + copyBlock() + '<p><a href="/research/views/">All saved views</a></p>';
    }

    // Applied view: name in the summary, modified marker, pinned banners.
    function showApplied(r) {
      if (!viewId || !r.ok || !Array.isArray(r.body.views)) return;
      var v = r.body.views.find(function (x) { return x.id === viewId; });
      var mark = slot.querySelector("[data-vw-applied]");
      banner.innerHTML = "";
      if (!v) { mark.textContent = ""; return; }
      var o = VS.open(kind, v), modified = !VS.equal(kind, o.params, currentParams(kind));
      mark.innerHTML = ': <span data-vw-name>' + esc(v.name) + "</span>" + (modified ? ' <span class="vw-mod" data-vw-modified>(modified)</span>' : "");
      if (!o.href) {
        banner.innerHTML = '<p role="status" data-banner="invalid-pin">' + esc(o.notes.join(" ")) + "</p>";
        return;
      }
      // The portfolio page names its pinned run itself.
      if (v.pin_mode === "pinned" && !modified && !byRun(kind)) {
        var latest = unpin(kind, o.params);
        banner.innerHTML = '<div class="rs-historical" data-banner="pinned"><strong>Pinned view.</strong> “' + esc(v.name) + "” shows the snapshot of " + esc(v.pinned_as_of) +
          '. <a href="' + esc(withView(VS.href(kind, latest), v.id)) + '" data-vw-latest>See the latest snapshot</a></div>';
      }
      afterLoad(function (screenMsg) {
        say((v.is_default && !modified ? "Default view " : "View ") + v.name + " applied" + (modified ? ", modified" : "") + "." + (screenMsg ? " " + screenMsg : ""));
      });
    }

    function latestOf(v) { return unpin(kind, VS.open(kind, v).params); }

    function openView(id) {
      var v = cache.body.views.find(function (x) { return x.id === id; }), n = box.querySelector("[data-vw-notice]");
      if (v.pin_mode === "pinned" && v.retained === false) {
        var near = Object.assign({}, VS.open(kind, v).params, { as_of: v.nearest_retained_as_of });
        n.innerHTML = '<div class="rs-historical" data-banner="not-retained" role="alert" tabindex="-1"><strong>The pinned ' + pinWord(kind) + ' is no longer kept.</strong> “' + esc(v.name) + "” was pinned to " + esc(v.pinned_as_of) +
          ", which is not retained." + (v.nearest_retained_as_of ? ' <a href="' + esc(withView(VS.href(kind, near), v.id)) + '" data-vw-nearest>Open the nearest kept snapshot, ' + esc(v.nearest_retained_as_of) + "</a>"
            // No kept snapshot named: the latest is still a usable next step, labelled as such (S06-22).
            : ' <a href="' + esc(withView(VS.href(kind, latestOf(v)), v.id)) + '" data-vw-latest>Open the same filters on the latest ' + (byRun(kind) ? "data" : "snapshot") + '</a>') + "</div>";
        (n.querySelector("a[data-vw-nearest], a[data-vw-latest]") || n.querySelector("[data-banner]")).focus();
        return;
      }
      var o = VS.open(kind, v);
      if (!o.href) {
        n.innerHTML = '<p role="alert" tabindex="-1" data-banner="invalid-pin">' + esc(o.notes.join(" ")) + "</p>";
        n.firstElementChild.focus();
        return;
      }
      var target = withView(o.href, v.id);
      if (o.notes.length || o.dropped.length) {
        n.innerHTML = '<div class="rs-historical" data-banner="migrated" role="alert"><strong>This view was saved with older filters.</strong><ul>' +
          o.notes.map(function (x) { return "<li>" + esc(x) + "</li>"; }).join("") +
          o.dropped.map(function (d) { return "<li data-dropped>“" + esc(d.key) + "” " + (d.reason === "unknown" ? "is no longer a filter and was dropped" : "had a value that no longer applies (" + esc(d.value) + ") and was dropped") + ".</li>"; }).join("") +
          '</ul><a href="' + esc(target) + '" data-vw-go>Open “' + esc(v.name) + "” with these changes</a></div>";
        n.querySelector("[data-vw-go]").focus();
        return;
      }
      root.location.assign(target);
    }

    det.addEventListener("toggle", async function () {
      if (!det.open) return;
      box.innerHTML = '<p class="rs-sub">Loading saved views…</p>';
      box.innerHTML = render(await list());
    });
    det.addEventListener("click", async function (e) {
      var t = e.target.closest("button");
      if (!t) return;
      if (t.hasAttribute("data-vw-open")) openView(t.getAttribute("data-vw-open"));
      else if (t.hasAttribute("data-vw-copy")) {
        var out = det.querySelector("[data-vw-copied]"), url = root.location.href;
        try { await root.navigator.clipboard.writeText(url); out.textContent = "Link copied."; }
        catch (err) { out.innerHTML = '<label>Link <input readonly value="' + esc(url) + '" data-vw-url></label>'; var i = out.querySelector("input"); i.focus(); i.select(); }
      }
    });
    det.addEventListener("submit", async function (e) {
      e.preventDefault();
      var f = e.target, msg = f.querySelector("[data-vw-msg]"), name = f.elements.name.value.trim(), pin = f.querySelector('input[name="pin"]:checked').value;
      if (!name) return;
      var c = VS.canonical(kind, currentParams(kind)), p = Object.assign({}, c.params);
      var asOf = pin === "pinned" && !byRun(kind) ? (p.as_of || view.dataset.asOf) : null;
      if (pin === "live") p = unpin(kind, p);
      // A stored run has its own date and depth.
      else if (byRun(kind)) { p = unpin(kind, p); delete p.depth; p[VS.SCHEMAS[kind].pin.key] = view.dataset.run; }
      var r = await api("POST", "", { kind: kind, name: name, params: p, params_schema_version: VS.SCHEMAS[kind].version, pin_mode: pin, as_of: asOf });
      if (r.status === 0 || r.status >= 500) {
        cache = null;
        var now = await list(), hit = now.ok && Array.isArray(now.body.views) && now.body.views.find(function (x) { return x.kind === kind && x.name === name; });
        if (hit) r = { ok: true, body: { id: hit.id } };
        else if (!now.ok) { msg.innerHTML = '<p class="aw-err" role="alert">No answer arrived, so we cannot tell whether the view was saved. Open this menu again to see.</p>'; say("We cannot tell whether the view was saved."); return; }
      }
      if (r.ok) {
        cache = null;
        var id = r.body.id;
        box.innerHTML = render(await list());
        say("View " + name + " saved.");
        if (id) { var b = box.querySelector('[data-vw-open="' + id + '"]'); if (b) b.focus(); }
        return;
      }
      msg.innerHTML = r.status === 409 ? '<p class="aw-err" role="alert">You already have a view called “' + esc(name) + "”. Choose another name.</p>"
        : r.status === 400 && r.body.fields ? '<p class="aw-err" role="alert">These filters cannot be saved: ' + esc(r.body.fields.join(", ")) + ".</p>"
        : r.status === 401 || r.status === 402 || r.status === 429 ? A.html(r, { feature: "Saved views" })
        : '<p class="aw-err" role="alert">The view was not saved. Try again.</p>';
      f.elements.name.focus();
      say("View not saved.");
    });

    // Filters changed in place (pushState) or by Back/Forward: re-check.
    var recheck = function () { if (cache && viewId) showApplied(cache); };
    view.addEventListener("defi:query", recheck);
    root.addEventListener("popstate", recheck);

    // Applied view or default view on entry.
    var bare = !Object.keys(params).length;
    if (viewId || bare) {
      list().then(function (r) {
        if (bare && r.ok && Array.isArray(r.body.views)) {
          var d = r.body.views.find(function (x) { return x.is_default && !(x.pin_mode === "pinned" && x.retained === false); });
          var target = d && VS.open(kind, d).href;
          if (target) { root.location.replace(withView(target, d.id)); return; }
        }
        showApplied(r);
        // Opening a live view moves the start of its "changed since" count.
        // Nothing on this screen depends on the answer.
        var opened = viewId && r.ok && Array.isArray(r.body.views) && r.body.views.find(function (x) { return x.id === viewId; });
        if (opened && opened.pin_mode === "live") api("PATCH", "/" + encodeURIComponent(viewId), { opened: true });
      });
    }
  }

  root.DefiViewsMenu = { mount: mount };
})(typeof window !== "undefined" ? window : globalThis);
