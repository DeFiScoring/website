/* DeFi Scoring – data-table.js (#535)
 *
 * The shared accessible table for research and workflow screens. A screen
 * describes its columns and hands over rows in the order the API gave them;
 * this module owns the markup, formatting, status cells, ordering and paging.
 * data-table-controls.js adds the interactive half (mount, sort buttons,
 * density, column choice, download); a table with none of these loads only
 * this file.
 *
 *   DefiTable.html(spec, state)   the table as a string
 *   DefiTable.fmt(value, quantity, unit)   ONE formatter per quantity
 *   DefiTable.order(spec, state)  the rows as displayed (API order unless the
 *                                 table is complete and the reader sorted it)
 *
 * Rules (from #535 and #137):
 *   - A table that is one page of a larger answer (spec.complete !== true) is
 *     never sorted or filtered in the browser. Its sortable headers, if any,
 *     are server sorts: they call spec.sort.onSort and the screen asks the API.
 *     A column with no server sort is not sortable on a paged table.
 *   - Missing, withheld and unavailable cells show a DefiStatus badge, never 0,
 *     and sort last in both directions.
 *
 * The spec and state fields: docs/data-table.md, "Spec reference".
 */
(function (root) {
  "use strict";

  var DENSITIES = ["comfortable", "compact"], T;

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
    return (neg ? "−" : "") + int + out + (parts[1] ? "." + parts[1] : "");
  }

  // The one formatting function per quantity (#535 acceptance 2). Returns
  // null for a missing value: the caller shows a status, never "0".
  function fmt(v, quantity, unit) {
    if (isMissing(v)) return null;
    var n = Number(v), sign = n < 0 ? "−" : "", x = T.quantities[quantity], p;
    if (x) return x(v, unit);
    switch (quantity) {
      case "usd": return isFinite(n) ? sign + "$" + group(String(v).replace(/^-/, "").replace(/(\.\d)$/, "$10")) : null;
      case "percent": p = Math.round(Math.abs(n) * 1000) / 10; return isFinite(n) ? (p ? sign : "") + group(p) + "%" : null;   // fraction 0–1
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
    if (c.text != null) return c.text;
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

  function classes(spec, col, pinned) {
    var cls = [col.quantity ? "num" : "", col.className || "", pinned === col ? "dt-pin" : ""].filter(Boolean).join(" ");
    return cls ? ' class="' + esc(cls) + '"' : "";
  }

  function headCell(spec, state, col, pinned) {
    var a = ' scope="col"' + classes(spec, col, pinned) + ' data-col="' + esc(col.key) + '"' + cellAttrs(col.headAttrs);
    var head = col.head || esc(col.label);
    if (!sortableCol(spec, col)) return "<th" + a + ">" + head + "</th>";
    var as = ariaSort(spec, state, col);
    return "<th" + a + ' data-sort="' + esc(col.sort) + '"' + (as ? ' aria-sort="' + as + '"' : "") +
      '><button type="button" class="' + (spec.plain ? esc(spec.sortClass || "") : "dt-sort") + '">' + head +
      (spec.plain ? "" : '<span class="dt-sort__dir" aria-hidden="true"></span>') + "</button></th>";
  }

  function bodyCell(spec, col, row, pinned) {
    var st = col.status ? col.status(row) : null;
    var v = rawValue(col, row);
    var inner;
    if (st) inner = badge(st.state, st.text, st.reason);
    else if (col.cell) inner = col.cell(row);
    else if (isMissing(v)) inner = badge("unavailable", "No value");
    else inner = esc(col.quantity ? fmt(v, col.quantity, col.unit) : v);
    var key = st ? null : sortKeyOf(col, row);
    var tag = col.rowHeader ? 'th scope="row"' : "td";
    return "<" + tag + classes(spec, col, pinned) + ' data-label="' + esc(col.dataLabel || col.label) + '"' +
      (key !== null && col.sort ? ' data-value="' + esc(key) + '"' : "") + (st ? ' data-status="' + esc(st.state) + '"' : "") +
      cellAttrs(typeof col.attrs === "function" ? col.attrs(row) : col.attrs) + ">" +
      inner + "</" + (col.rowHeader ? "th" : "td") + ">";
  }

  function bodyRow(spec, cols, row, pinned) {
    var a = spec.rowKey ? ' data-row="' + esc(spec.rowKey(row)) + '"' : "";
    a += cellAttrs(spec.rowAttrs && spec.rowAttrs(row));
    var span = spec.span ? spec.span(row) : null;
    if (span == null) return "<tr" + a + ">" + cols.map(function (c) { return bodyCell(spec, c, row, pinned); }).join("") + "</tr>";
    return "<tr" + a + ">" + bodyCell(spec, cols[0], row, pinned) + '<td colspan="' + (cols.length - 1) + '">' + span + "</td></tr>";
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
    var cls = spec.plain ? spec.className || "" : ["dt", spec.className || "", "dt--" + state.density, f.stickyHeader ? "dt--sticky" : "", f.pinFirst ? "dt--pin" : ""].filter(Boolean).join(" ");
    var out = [T.controls ? T.controls(spec, state) : ""]; // data-table-controls.js
    cls = esc(cls);
    if (!rows.length) {
      var zero = spec.filtered;
      out.push('<p class="dt-empty" data-state="' + (zero ? "zero-match" : "empty") + '">' +
        esc(zero ? (spec.zeroMatch || "No rows match these filters.") : (spec.empty || "No rows yet.")) + "</p>");
      return out.join("");
    }
    var capId = spec.labelledBy || id + "-cap", region = spec.region === false ? null : spec.region || {};
    if (region) {
      out.push('<div class="' + esc(region.className || "dt-scroll") + '" role="region" tabindex="0" ' +
        (region.label ? 'aria-label="' + esc(region.label) : 'aria-labelledby="' + esc(capId)) + '">');
    }
    out.push('<table class="' + cls + '" id="' + esc(id) + '"' + cellAttrs(spec.tableAttrs) + (spec.labelledBy ? ' aria-labelledby="' + esc(capId) + '">'
      : '><caption id="' + esc(capId) + '">' + esc(captionText(spec, rows.length)) + "</caption>"));
    out.push("<thead><tr>" + cols.map(function (c) { return headCell(spec, state, c, pin); }).join("") + "</tr></thead><tbody>");
    rows.forEach(function (r) { out.push(bodyRow(spec, cols, r, pin)); });
    out.push("</tbody>");
    if (spec.foot) {
      out.push("<tfoot>" + spec.foot.map(function (f) {
        return f.note == null ? bodyRow(spec, cols, f, pin) : '<tr><td colspan="' + cols.length + '"' + cellAttrs(f.attrs) + ">" + f.note + "</td></tr>";
      }).join("") + "</tfoot>");
    }
    out.push("</table>" + (region ? "</div>" : ""));
    out.push(pagingHtml(spec));
    return out.join("");
  }

  function loading(host, title) {
    host.setAttribute("aria-busy", "true");
    host.innerHTML = '<p class="dt-empty" data-state="loading">Loading ' + esc((title || "rows").toLowerCase()) + "…</p>";
  }

  T = root.DefiTable = {
    html: html, loading: loading, fmt: fmt, group: group, order: order, visibleColumns: visibleColumns, DENSITIES: DENSITIES.slice(), quantities: {},   // table-money.js adds to these
    // For data-table-controls.js.
    parts: { esc: esc, isMissing: isMissing, rawValue: rawValue, density: density, defaultState: defaultState, canClientSort: canClientSort },
  };

  // The markup makes every scrolling region a Tab stop, so that it can be
  // scrolled by keyboard. Where nothing scrolls the stop does nothing, so it is
  // taken away, and given back when a narrower window, larger text or new
  // content makes the region scroll. Pages insert the HTML when they like: the
  // regions are found here. A browser without the observers keeps every stop.
  (function () {
    var doc = root.document;
    if (!doc || !root.MutationObserver || !root.ResizeObserver) return;
    var known = new WeakSet();
    function fit(r) {
      var css = root.getComputedStyle(r), scrolls = function (how) { return how === "auto" || how === "scroll"; };
      var can = (scrolls(css.overflowX) && r.scrollWidth > r.clientWidth) || (scrolls(css.overflowY) && r.scrollHeight > r.clientHeight);
      if (can) r.setAttribute("tabindex", "0");
      else if (r !== doc.activeElement) r.removeAttribute("tabindex"); // the focus is not taken from under the reader
    }
    var sizes = new root.ResizeObserver(function (list) {
      list.forEach(function (e) { var r = e.target.nodeName === "TABLE" ? e.target.parentNode : e.target; if (r && known.has(r)) fit(r); });
    });
    function find() {
      [].forEach.call(doc.querySelectorAll('[role="region"] > table'), function (table) {
        var r = table.parentNode;
        if (known.has(table) || !(known.has(r) || r.getAttribute("tabindex") === "0")) return;
        if (!known.has(r)) { known.add(r); sizes.observe(r); }
        known.add(table); sizes.observe(table);
      });
    }
    new root.MutationObserver(find).observe(doc, { childList: true, subtree: true });
    doc.addEventListener("focusout", function (e) { if (known.has(e.target)) root.setTimeout(fit, 0, e.target); });
    find();
  })();
})(typeof window !== "undefined" ? window : globalThis);
