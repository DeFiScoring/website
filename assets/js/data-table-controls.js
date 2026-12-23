/* DeFi Scoring – data-table-controls.js (#535)
 *
 * The interactive half of the shared table; load it after data-table.js.
 *
 *   DefiTable.mount(host, spec, state)   render into host and wire the controls;
 *                                 returns { update(spec), state(), table() }
 *   DefiTable.download(spec, state)        { filename, mime, text, rows }
 *   DefiTable.readUrl(search, prefix) / writeUrl(params, state, prefix)
 *
 * Rules:
 *   - Column choice and density are screen URL parameters (cols=, density=),
 *     so a saved view (#233) carries them. The row-header column cannot be
 *     hidden.
 *   - Downloaded rows are exactly the displayed rows and visible columns, with
 *     as_of, filters, model version, snapshot id and the demo flag.
 *   - Every change (sort, density, columns, page) is spoken once through the
 *     view's live region (DefiStatus.announce).
 */
(function (root) {
  "use strict";

  var T = root.DefiTable, P = T.parts, DENSITIES = T.DENSITIES;
  var esc = P.esc, isMissing = P.isMissing, rawValue = P.rawValue, density = P.density, defaultState = P.defaultState, canClientSort = P.canClientSort;
  var html = T.html, order = T.order, visibleColumns = T.visibleColumns;

  function controlsHtml(spec, state) {
    var f = spec.features || {}, id = spec.id || "dt", out = [];
    if (f.density) {
      out.push('<div class="dt-density" role="group" aria-label="Row density">' + DENSITIES.map(function (d) {
        return '<button type="button" class="dt-btn" data-density="' + d + '" aria-pressed="' + (state.density === d) + '">' +
          (d === "compact" ? "Compact" : "Comfortable") + "</button>";
      }).join("") + "</div>");
    }
    var optional = (spec.columns || []).filter(function (c) { return c.optional && !c.rowHeader; });
    if (f.chooser && optional.length) {
      var vis = visibleColumns(spec, state).map(function (c) { return c.key; });
      out.push('<details class="dt-chooser"><summary class="dt-btn">Columns</summary><fieldset><legend>Show columns</legend>' +
        optional.map(function (c) {
          return '<label><input type="checkbox" data-col-toggle="' + esc(c.key) + '"' + (vis.indexOf(c.key) >= 0 ? " checked" : "") + "> " + esc(c.label) + "</label>";
        }).join("") + "</fieldset></details>");
    }
    if (f.download && spec.download) {
      out.push('<button type="button" class="dt-btn" data-download>Download these rows<span class="defi-sr-only"> (' +
        esc((spec.caption || {}).title || "table") + ", JSON)</span></button>");
    }
    return out.length ? '<div class="dt-controls" id="' + esc(id) + '-controls">' + out.join("") + "</div>" : "";
  }

  // ---- Download -------------------------------------------------------------
  function download(spec, state) {
    state = Object.assign(defaultState(spec), state || {});
    var d = spec.download || {}, meta = d.meta || {};
    var cols = visibleColumns(spec, state);
    var rows = order(spec, state).map(function (r) {
      var o = {};
      cols.forEach(function (c) {
        var st = c.status ? c.status(r) : null;
        var v = st ? null : rawValue(c, r);
        o[c.key] = isMissing(v) ? null : v;
        if (st || isMissing(v)) o[c.key + "_status"] = st ? st.state : "unavailable";
      });
      return o;
    });
    var body = {
      as_of: meta.as_of == null ? null : meta.as_of,
      filters: meta.filters || {},
      model_version: meta.model_version == null ? null : meta.model_version,
      snapshot_id: meta.snapshot_id == null ? null : meta.snapshot_id,
      demo: meta.demo === true,
      page: spec.paging ? { page: spec.paging.page, pages: spec.paging.pages, total: spec.paging.total == null ? null : spec.paging.total } : null,
      columns: cols.map(function (c) { return { key: c.key, label: c.label, quantity: c.quantity || null, unit: c.unit || (c.quantity === "usd" ? "USD" : null) }; }),
      rows: rows,
    };
    var name = (d.name || "rows") + (body.snapshot_id ? "-" + body.snapshot_id : "") + (body.demo ? "-demo" : "") + ".json";
    return { filename: name.replace(/[^A-Za-z0-9._-]/g, "_"), mime: "application/json", text: JSON.stringify(body, null, 2) + "\n", rows: rows, body: body };
  }

  // ---- URL state ----------------------------------------------------------------
  function readUrl(search, prefix) {
    var p = new URLSearchParams(search || "");
    var pre = prefix || "";
    var cols = p.get(pre + "cols");
    var density = p.get(pre + "density");
    return {
      cols: cols == null ? null : cols.split(",").filter(Boolean),
      density: DENSITIES.indexOf(density) >= 0 ? density : "comfortable",
    };
  }
  function writeUrl(params, state, prefix) {
    var pre = prefix || "";
    if (state.cols) params.set(pre + "cols", state.cols.join(",")); else params.delete(pre + "cols");
    if (state.density && state.density !== "comfortable") params.set(pre + "density", state.density); else params.delete(pre + "density");
    return params;
  }

  // ---- DOM wiring -------------------------------------------------------------------
  function announce(host, msg) {
    var S = root.DefiStatus;
    if (S && S.announce) S.announce((host.closest && host.closest("[data-defi-view]")) || host.ownerDocument.body, msg);
  }

  function saveFile(doc, file) {
    var blob = new Blob([file.text], { type: file.mime });
    var a = doc.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = file.filename;
    doc.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 0);
  }

  function mount(host, spec, initial) {
    var state = Object.assign(defaultState(spec), initial || {});
    if (spec.sort && !canClientSort(spec)) { state.sortKey = null; state.sortDir = null; }

    function draw(focusSel) {
      host.innerHTML = html(spec, state);
      host.removeAttribute("aria-busy");
      if (focusSel) { var el = host.querySelector(focusSel); if (el) el.focus(); }
    }

    function colByKey(k) { return (spec.columns || []).filter(function (c) { return c.key === k; })[0]; }

    host.addEventListener("click", function (e) {
      var t = e.target.closest ? e.target.closest("button, a") : null;
      if (!t || !host.contains(t)) return;
      if (t.classList.contains("dt-sort")) {
        var th = t.closest("th"), col = colByKey(th.getAttribute("data-col"));
        var cur = th.getAttribute("aria-sort");
        var dir = cur === "ascending" ? "descending" : cur === "descending" ? "ascending" : (col.sortFirst || "ascending");
        if (canClientSort(spec)) {
          state.sortKey = col.key; state.sortDir = dir;
          draw('th[data-col="' + col.key + '"] .dt-sort');
          announce(host, "Sorted by " + col.label + ", " + dir + ".");
        } else if (spec.sort && spec.sort.onSort) {
          spec.sort.onSort(col.serverSort, dir);   // the screen asks the API and calls update()
        }
        return;
      }
      if (t.hasAttribute("data-density")) {
        state.density = density(t.getAttribute("data-density"));
        draw('[data-density="' + state.density + '"]');
        announce(host, (state.density === "compact" ? "Compact" : "Comfortable") + " rows.");
        if (spec.onState) spec.onState(Object.assign({}, state));
        return;
      }
      if (t.hasAttribute("data-download")) {
        saveFile(host.ownerDocument, download(spec, state));
        announce(host, "Downloaded " + order(spec, state).length + " rows.");
        return;
      }
      if (t.hasAttribute("data-page") && spec.paging && spec.paging.onPage) {
        e.preventDefault();
        spec.paging.onPage(Number(t.getAttribute("data-page")));
      }
    });

    host.addEventListener("change", function (e) {
      var t = e.target;
      if (!t.hasAttribute || !t.hasAttribute("data-col-toggle")) return;
      var keys = Array.prototype.slice.call(host.querySelectorAll("[data-col-toggle]"))
        .filter(function (x) { return x.checked; }).map(function (x) { return x.getAttribute("data-col-toggle"); });
      state.cols = keys;
      var key = t.getAttribute("data-col-toggle"), on = t.checked;
      draw(null);
      var det = host.querySelector(".dt-chooser");
      if (det) det.open = true;
      var again = host.querySelector('[data-col-toggle="' + key + '"]');
      if (again) again.focus();
      announce(host, (colByKey(key) || {}).label + " column " + (on ? "shown" : "hidden") + ".");
      if (spec.onState) spec.onState(Object.assign({}, state));
    });

    draw(null);
    return {
      update: function (next, opts) {
        spec = next;
        if (!canClientSort(spec)) { state.sortKey = null; state.sortDir = null; }
        draw(null);
        if (opts && opts.announce) announce(host, opts.announce);
      },
      state: function () { return Object.assign({}, state); },
      table: function () { return host.querySelector("table"); },
    };
  }

  Object.assign(T, { controls: controlsHtml, mount: mount, download: download, readUrl: readUrl, writeUrl: writeUrl });
})(typeof window !== "undefined" ? window : globalThis);
