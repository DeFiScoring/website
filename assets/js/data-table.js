/* DeFi Scoring – data-table.js (#535)
 *
 * The shared accessible table for research and workflow screens. A screen
 * describes its columns and hands over rows in the order the API gave them;
 * this module owns the markup, formatting, status cells, sorting rules,
 * density, column choice, paging controls and "Download these rows".
 *
 *   DefiTable.mount(host, spec)   render into host and wire the controls;
 *                                 returns { update(spec), state(), table() }
 *   DefiTable.html(spec, state)   the same markup as a string, for tables with no
 *                                 controls (no sortable columns, no features): a
 *                                 static string cannot wire buttons; mount() can
 *   DefiTable.fmt(value, quantity, unit)   ONE formatter per quantity
 *   DefiTable.order(spec, state)  the rows as displayed (API order unless the
 *                                 table is complete and the reader sorted it)
 *   DefiTable.download(spec, state)        { filename, mime, text, rows }
 *   DefiTable.readUrl(search, prefix) / writeUrl(params, state, prefix)
 *
 * Rules (from #535 and #137):
 *   - A table that is one page of a larger answer (spec.complete !== true) is
 *     never sorted or filtered in the browser. Its sortable headers, if any,
 *     are server sorts: they call spec.sort.onSort and the screen asks the API.
 *     A column with no server sort is not sortable on a paged table.
 *   - Missing, withheld and unavailable cells show a DefiStatus badge, never 0,
 *     and sort last in both directions.
 *   - Column choice and density are screen URL parameters (cols=, density=),
 *     so a saved view (#233) carries them. The row-header column cannot be
 *     hidden.
 *   - Downloaded rows are exactly the displayed rows and visible columns, with
 *     as_of, filters, model version, snapshot id and the demo flag.
 *   - Every change (sort, density, columns, page) is spoken once through the
 *     view's live region (DefiStatus.announce).
 *
 * spec = {
 *   id: "rs-table",                    table id (controls derive ids from it)
 *   className: "rs-table",             extra table class
 *   caption: { title, asOf, denominator, note },
 *   columns: [{
 *     key, label,
 *     quantity: "usd"|"percent"|"severity"|"count"|"number",  (formatted by fmt)
 *     unit,                            shown after "number" values
 *     value(row) -> raw value          defaults to row[key]; null = missing
 *     status(row) -> null | { state, text, reason }   a status cell instead of a value
 *     cell(row) -> html                custom cell body (escaped by the caller)
 *     rowHeader: true,                 <th scope="row">; always visible
 *     sort: "number"|"text",           sortable (client when complete, else server)
 *     serverSort: "rank",              API sort key; on a paged table only these sort
 *     optional: true,                  may be hidden by the column chooser
 *     hidden: true,                    hidden by default
 *     className,                       extra cell class ("num" is added for quantities)
 *     attrs: { name: value },          extra attributes on every body cell (test hooks)
 *   }],
 *   rows: [...],                       in API order
 *   rowKey(row) -> string,             data-row attribute
 *   rowAttrs(row) -> { name: value },  extra <tr> attributes
 *   complete: true,                    every row of the answer is loaded
 *   sort: { key, dir, onSort(key, dir) },   current (server) sort
 *   paging: { page, pages, total, href(page)? , onPage(page)? },
 *   features: { stickyHeader, pinFirst (pins the row-header column), density, chooser, download },
 *   empty: "No assets yet.",  zeroMatch: "No asset matches these filters.",
 *   filtered: true,                    zero rows means zero-match, not empty
 *   download: { name, meta: { as_of, filters, model_version, snapshot_id, demo } },
 *   onState(state)                     called after density/columns change
 * }
 * state = { cols: [keys] | null, density: "comfortable"|"compact", sortKey, sortDir }
 */
(function (root) {
  "use strict";

  var DENSITIES = ["comfortable", "compact"];

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  // Only the two known densities ever reach markup; anything else is the default.
  function density(d) {
    return DENSITIES.indexOf(d) >= 0 ? d : "comfortable";
  }

  // Extra cell attributes: names limited to plain attribute names, values escaped.
  var ATTR_NAME = /^[a-z][a-z0-9-]*$/;
  function cellAttrs(attrs) {
    return Object.keys(attrs || {}).filter(function (k) { return ATTR_NAME.test(k) && !/^on/.test(k); })
      .map(function (k) { return " " + k + '="' + esc(attrs[k]) + '"'; }).join("");
  }

  function isMissing(v) {
    return v == null || v === "" || (typeof v === "number" && !isFinite(v));
  }

  // Digit grouping on the decimal STRING, so a USD amount the API sends as
  // "1234567.891" keeps every digit it was given (no float rounding).
  function group(dec) {
    var s = String(dec), neg = s.charAt(0) === "-";
    if (neg) s = s.slice(1);
    var parts = s.split("."), int = parts[0], out = "";
    while (int.length > 3) { out = "," + int.slice(-3) + out; int = int.slice(0, -3); }
    return (neg ? "-" : "") + int + out + (parts[1] ? "." + parts[1] : "");
  }

  // The one formatting function per quantity (#535 acceptance 2). Returns
  // null for a missing value: the caller shows a status, never "0".
  function fmt(v, quantity, unit) {
    if (isMissing(v)) return null;
    var n = Number(v);
    switch (quantity) {
      case "usd": return isFinite(n) ? (n < 0 ? "-$" + group(String(v).replace(/^-/, "")) : "$" + group(v)) : null;
      case "percent": return isFinite(n) ? Math.round(n * 1000) / 10 + "%" : null;   // fraction 0–1
      case "severity": return isFinite(n) ? String(Math.round(n)) : null;            // 0–100, higher = more risk
      case "count": return isFinite(n) ? group(String(Math.round(n))) : null;
      default:
        if (!isFinite(n) || typeof v === "boolean") return String(v);
        var s = n.toLocaleString("en-US", { maximumFractionDigits: 2 });
        return unit === "%" ? s + "%" : unit ? s + " " + unit : s;
    }
  }

  function badge(state, text, reason) {
    var S = root.DefiStatus;
    var b = S && S.badge ? S.badge(state, { text: text })
      : '<span class="defi-state-badge" data-state="' + esc(state) + '">' + esc(text || state) + "</span>";
    return b + (reason ? '<span class="dt-reason">' + esc(reason) + "</span>" : "");
  }

  function rawValue(col, row) {
    if (col.status && col.status(row)) return null;
    return col.value ? col.value(row) : row[col.key];
  }

  function sortKeyOf(col, row) {
    var v = rawValue(col, row);
    if (isMissing(v)) return null;
    if (col.sort === "number") { var n = Number(v); return isFinite(n) ? n : null; }
    return String(v).toLowerCase();
  }

  function defaultState(spec) {
    return { cols: null, density: "comfortable", sortKey: null, sortDir: null };
  }

  function visibleColumns(spec, state) {
    var cols = spec.columns || [];
    if (!state.cols) return cols.filter(function (c) { return !c.hidden; });
    return cols.filter(function (c) { return c.rowHeader || !c.optional || state.cols.indexOf(c.key) >= 0; });
  }

  function canClientSort(spec) { return spec.complete === true; }

  function sortableCol(spec, col) {
    if (!col.sort) return false;
    return canClientSort(spec) || !!(col.serverSort && spec.sort && spec.sort.onSort);
  }

  // The rows as displayed. API order is kept unless every row is loaded AND
  // the reader chose a column; missing values go last in both directions.
  function order(spec, state) {
    var rows = (spec.rows || []).slice();
    if (!canClientSort(spec) || !state || !state.sortKey) return rows;
    var col = (spec.columns || []).filter(function (c) { return c.key === state.sortKey; })[0];
    if (!col || !col.sort) return rows;
    var desc = state.sortDir === "descending";
    return rows.map(function (r, i) { return { r: r, i: i, k: sortKeyOf(col, r) }; }).sort(function (a, b) {
      if (a.k === null && b.k === null) return a.i - b.i;
      if (a.k === null) return 1;
      if (b.k === null) return -1;
      var c = col.sort === "number" ? a.k - b.k : (a.k < b.k ? -1 : a.k > b.k ? 1 : 0);
      return (desc ? -c : c) || a.i - b.i;
    }).map(function (o) { return o.r; });
  }

  function utcDay(asOf) {
    if (asOf == null || asOf === "") return null;
    var d = new Date(asOf);
    return isNaN(d.getTime()) ? String(asOf) : d.toISOString().slice(0, 16).replace("T", " ") + " UTC";
  }

  function captionText(spec, shown) {
    var c = spec.caption || {};
    var bits = [c.title || "Table"];
    var when = utcDay(c.asOf);
    if (when) bits.push("as of " + when);
    if (c.denominator != null) bits.push("showing " + shown + " of " + c.denominator);
    if (c.note) bits.push(c.note);
    return bits.join(" · ");
  }

  function ariaSort(spec, state, col) {
    if (canClientSort(spec)) {
      return state.sortKey === col.key ? state.sortDir : null;
    }
    var s = spec.sort || {};
    return s.key && s.key === col.serverSort ? (s.dir || "ascending") : null;
  }

  function headCell(spec, state, col, i, pinned) {
    var cls = [col.quantity ? "num" : "", col.className || "", pinned === col ? "dt-pin" : ""].filter(Boolean).join(" ");
    var a = ' scope="col"' + (cls ? ' class="' + esc(cls) + '"' : "") + ' data-col="' + esc(col.key) + '"';
    if (!sortableCol(spec, col)) return "<th" + a + ">" + esc(col.label) + "</th>";
    var as = ariaSort(spec, state, col);
    return "<th" + a + ' data-sort="' + esc(col.sort) + '"' + (as ? ' aria-sort="' + as + '"' : "") +
      '><button type="button" class="dt-sort">' + esc(col.label) + '<span class="dt-sort__dir" aria-hidden="true"></span></button></th>';
  }

  function bodyCell(col, row, i, pinned) {
    var st = col.status ? col.status(row) : null;
    var v = rawValue(col, row);
    var inner;
    if (st) inner = badge(st.state, st.text, st.reason);
    else if (col.cell) inner = col.cell(row);
    else if (isMissing(v)) inner = badge("unavailable", "No value");
    else inner = esc(col.quantity ? fmt(v, col.quantity, col.unit) : v);
    var key = st ? null : sortKeyOf(col, row);
    var cls = [col.quantity ? "num" : "", col.className || "", pinned === col ? "dt-pin" : ""].filter(Boolean).join(" ");
    var tag = col.rowHeader ? 'th scope="row"' : "td";
    return "<" + tag + (cls ? ' class="' + esc(cls) + '"' : "") + ' data-label="' + esc(col.label) + '"' +
      (key !== null && col.sort ? ' data-value="' + esc(key) + '"' : "") + (st ? ' data-status="' + esc(st.state) + '"' : "") +
      cellAttrs(col.attrs) + ">" +
      inner + "</" + (col.rowHeader ? "th" : "td") + ">";
  }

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

  function pagingHtml(spec) {
    var p = spec.paging;
    if (!p || !(p.pages > 1)) return "";
    var link = function (n, label, rel) {
      var off = n < 1 || n > p.pages;
      if (off) return '<span class="dt-page dt-page--off" aria-disabled="true">' + label + "</span>";
      return p.href ? '<a class="dt-page" rel="' + rel + '" href="' + esc(p.href(n)) + '" data-page="' + n + '">' + label + "</a>"
        : '<button type="button" class="dt-page" data-page="' + n + '">' + label + "</button>";
    };
    return '<nav class="dt-paging" aria-label="' + esc(((spec.caption || {}).title || "Table") + " pages") + '">' +
      link(p.page - 1, "Previous page", "prev") +
      '<span class="dt-page-at" aria-current="page">Page ' + p.page + " of " + p.pages + (p.total != null ? " · " + group(String(p.total)) + " rows" : "") + "</span>" +
      link(p.page + 1, "Next page", "next") + "</nav>";
  }

  function html(spec, state) {
    state = Object.assign(defaultState(spec), state || {});
    state.density = density(state.density);
    var f = spec.features || {};
    var cols = visibleColumns(spec, state);
    var rows = order(spec, state);
    var id = spec.id || "dt";
    // The pinned column is the identifying one: the row header, else the first.
    var pin = f.pinFirst ? (cols.filter(function (c) { return c.rowHeader; })[0] || cols[0]) : null;
    var cls = ["dt", spec.className || "", "dt--" + state.density, f.stickyHeader ? "dt--sticky" : "", f.pinFirst ? "dt--pin" : ""].filter(Boolean).join(" ");
    var out = [controlsHtml(spec, state)];
    cls = esc(cls);
    if (!rows.length) {
      var zero = spec.filtered;
      out.push('<p class="dt-empty" data-state="' + (zero ? "zero-match" : "empty") + '">' +
        esc(zero ? (spec.zeroMatch || "No rows match these filters.") : (spec.empty || "No rows yet.")) + "</p>");
      return out.join("");
    }
    out.push('<div class="dt-scroll" role="region" tabindex="0" aria-labelledby="' + esc(id) + '-cap">');
    out.push('<table class="' + cls + '" id="' + esc(id) + '"><caption id="' + esc(id) + '-cap">' + esc(captionText(spec, rows.length)) + "</caption>");
    out.push("<thead><tr>" + cols.map(function (c, i) { return headCell(spec, state, c, i, pin); }).join("") + "</tr></thead><tbody>");
    rows.forEach(function (r) {
      var attrs = spec.rowAttrs ? spec.rowAttrs(r) : {};
      var a = spec.rowKey ? ' data-row="' + esc(spec.rowKey(r)) + '"' : "";
      Object.keys(attrs || {}).forEach(function (k) { a += " " + esc(k) + '="' + esc(attrs[k]) + '"'; });
      out.push("<tr" + a + ">" + cols.map(function (c, i) { return bodyCell(c, r, i, pin); }).join("") + "</tr>");
    });
    out.push("</tbody></table></div>");
    out.push(pagingHtml(spec));
    return out.join("");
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

  function loading(host, title) {
    host.setAttribute("aria-busy", "true");
    host.innerHTML = '<p class="dt-empty" data-state="loading">Loading ' + esc((title || "rows").toLowerCase()) + "…</p>";
  }

  root.DefiTable = {
    mount: mount, html: html, loading: loading, fmt: fmt, group: group, order: order, download: download,
    readUrl: readUrl, writeUrl: writeUrl, visibleColumns: visibleColumns, DENSITIES: DENSITIES.slice(),
  };
})(typeof window !== "undefined" ? window : globalThis);
