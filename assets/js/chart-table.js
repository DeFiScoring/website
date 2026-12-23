/* DeFi Scoring – chart-table.js
 *
 * Text and table equivalents for charts (issue #137), and the sortable rank
 * table contract for the public index (#217).
 *
 * A canvas is a picture: a screen reader cannot read it, a keyboard cannot
 * reach a point on it, and nobody can copy a value out of it. For every chart
 * this file renders, from the SAME data object the chart is drawn from:
 *   - a one-sentence text summary, which is also the canvas's description;
 *   - a "View data" disclosure (a real button with aria-expanded);
 *   - a native <table> with a caption (title, units, as-of), column headers
 *     and row headers.
 * The table does not depend on the chart library. If Chart.js fails to load,
 * the caller hides the canvas and calls attach() with { expanded: true }, and
 * the table becomes the presentation.
 *
 * Missing values are a labelled status (window.DefiStatus, assets/js/state.js),
 * never 0.
 *
 * Public API (window.DefiChartTable):
 *   attach(canvas, spec)   build or refresh the summary, disclosure and table
 *                          for a canvas; returns the table element
 *   loading(canvas, spec)  busy table region, no stale rows
 *   sortable(table, opts)  keyboard-sortable headers with aria-sort
 *   fmtNum(v, unit)        tabular number + unit, or null for missing
 *
 * spec: {
 *   title,           "Score trend"
 *   summary,         one sentence; becomes the canvas description
 *   unit,            shown in the caption, e.g. "score, 300–850"
 *   asOf,            ISO/Date/ms; printed in the caption in UTC
 *   period, source,  what the points cover and where they come from
 *   entry,           chart-catalogue entry (#534). With it, unit, period,
 *                    source and as-of are printed under the chart, and one that
 *                    was not supplied reads "not stated"
 *   columns: [{ key, label, unit?, numeric?, rowHeader?, format? }],
 *   rows: [{ [key]: value }],
 *   empty,           sentence for zero rows ("No snapshots yet.")
 *   expanded,        open the disclosure (use when the canvas is hidden)
 * }
 */
(function (root) {
  "use strict";

  var seq = 0;

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  function isMissing(v) {
    return v == null || v === "" || (typeof v === "number" && !isFinite(v));
  }

  function utc(asOf) {
    if (asOf == null || asOf === "") return null;
    // A record dated to the day has no time of day to report.
    if (typeof asOf === "string" && /^\d{4}-\d{2}-\d{2}$/.test(asOf)) return isNaN(Date.parse(asOf)) ? null : asOf;
    var d = asOf instanceof Date ? asOf : new Date(asOf);
    if (isNaN(d.getTime())) return null;
    return d.toISOString().slice(0, 16).replace("T", " ") + " UTC";
  }

  function missingHtml() {
    var S = root.DefiStatus;
    if (S && S.badge) return S.badge("unavailable", { text: "No value" });
    return '<span class="defi-state-badge" data-state="unavailable">No value</span>';
  }

  function fmtNum(v, unit) {
    if (isMissing(v)) return null;
    var n = typeof v === "number" ? v : Number(v);
    if (!isFinite(n)) return String(v);
    var s = n.toLocaleString("en-US", { maximumFractionDigits: 2 });
    return unit === "%" ? s + "%" : unit ? s + " " + unit : s;
  }

  function cellHtml(col, row) {
    var v = row[col.key];
    if (isMissing(v)) return missingHtml();
    if (col.format) return esc(col.format(v, row));
    if (col.numeric) return esc(fmtNum(v, col.unit));
    return esc(v);
  }

  // The host sits after the canvas's sized wrapper (templates give the canvas
  // a fixed-height parent), so the table never fights the chart for height.
  function hostFor(canvas) {
    var id = canvas.id || ("defi-chart-" + (++seq));
    if (!canvas.id) canvas.id = id;
    var doc = canvas.ownerDocument;
    var host = doc.querySelector('[data-chart-table-for="' + id + '"]');
    if (!host) {
      host = doc.createElement("div");
      host.className = "defi-chart-data";
      host.setAttribute("data-chart-table-for", id);
      var anchor = canvas.parentElement && canvas.parentElement.children.length === 1 ? canvas.parentElement : canvas;
      anchor.insertAdjacentElement("afterend", host);
    }
    return host;
  }

  function caption(spec) {
    var bits = [esc(spec.title || "Chart data")];
    if (spec.unit) bits.push(esc(spec.unit));
    var when = utc(spec.asOf);
    if (when) bits.push("as of " + esc(when));
    if (spec.universe) bits.push(esc(spec.universe));
    return bits.join(" · ");
  }

  // Required labels (#534), visible without opening the table.
  function labelsHtml(spec) {
    if (!spec.entry) return "";
    return '<p class="defi-chart-data__labels">' + [
      ["Unit", spec.unit], ["Period", spec.period], ["Source", spec.source], ["As of", utc(spec.asOf)],
    ].map(function (x) { return x[0] + ": " + esc(x[1] || "not stated"); }).join(" · ") + "</p>";
  }

  function tableHtml(spec, tid) {
    var cols = spec.columns || [];
    var rows = spec.rows || [];
    var h = ['<table class="defi-table defi-chart-data__table" id="' + tid + '">'];
    h.push("<caption>" + caption(spec) + "</caption>");
    h.push("<thead><tr>");
    cols.forEach(function (c) {
      h.push('<th scope="col"' + (c.numeric ? ' class="num"' : "") + ">" + esc(c.label) +
        (c.unit && c.unit !== "%" ? ' <span class="defi-chart-data__unit">(' + esc(c.unit) + ")</span>" : "") + "</th>");
    });
    h.push("</tr></thead><tbody>");
    if (!rows.length) {
      h.push('<tr class="defi-chart-data__empty"><td colspan="' + Math.max(1, cols.length) + '">' +
        esc(spec.empty || "No data to show.") + "</td></tr>");
    }
    rows.forEach(function (r) {
      h.push("<tr>");
      cols.forEach(function (c) {
        var tag = c.rowHeader ? 'th scope="row"' : "td";
        var cls = c.numeric ? ' class="num"' : "";
        var val = r[c.key];
        var dv = isMissing(val) ? "" : ' data-value="' + esc(val) + '"';
        h.push("<" + tag + cls + dv + ">" + cellHtml(c, r) + "</" + (c.rowHeader ? "th" : "td") + ">");
      });
      h.push("</tr>");
    });
    h.push("</tbody></table>");
    return h.join("");
  }

  function wireDisclosure(host, expanded) {
    var btn = host.querySelector(".defi-chart-data__toggle");
    var panel = host.querySelector(".defi-chart-data__panel");
    function set(open) {
      btn.setAttribute("aria-expanded", open ? "true" : "false");
      btn.textContent = open ? "Hide data" : "View data";
      panel.hidden = !open;
    }
    btn.addEventListener("click", function () { set(btn.getAttribute("aria-expanded") !== "true"); });
    set(!!expanded);
  }

  function labelCanvas(canvas, spec, sid) {
    canvas.setAttribute("role", "img");
    canvas.setAttribute("aria-label", spec.title || "Chart");
    canvas.setAttribute("aria-describedby", sid);
    // Fallback content for browsers that read inside canvas.
    canvas.textContent = spec.summary || "";
  }

  function attach(canvas, spec) {
    if (!canvas) return null;
    spec = spec || {};
    var host = hostFor(canvas);
    var id = canvas.id;
    var sid = id + "-summary", pid = id + "-data", tid = id + "-table";
    var wasOpen = host.querySelector(".defi-chart-data__toggle");
    var open = spec.expanded != null ? spec.expanded : (wasOpen ? wasOpen.getAttribute("aria-expanded") === "true" : false);
    host.removeAttribute("aria-busy");
    host.innerHTML =
      '<p class="defi-chart-data__summary" id="' + sid + '">' + esc(spec.summary || "") + "</p>" + labelsHtml(spec) +
      '<button type="button" class="defi-chart-data__toggle" aria-expanded="false" aria-controls="' + pid + '">View data</button>' +
      '<div class="defi-chart-data__panel" id="' + pid + '" hidden>' + tableHtml(spec, tid) + "</div>";
    wireDisclosure(host, open);
    labelCanvas(canvas, spec, sid);
    return host.querySelector("table");
  }

  function loading(canvas, spec) {
    if (!canvas) return;
    spec = spec || {};
    var host = hostFor(canvas);
    host.setAttribute("aria-busy", "true");
    host.innerHTML = '<p class="defi-chart-data__summary" id="' + canvas.id + '-summary">Loading ' +
      esc((spec.title || "chart data").toLowerCase()) + "…</p>";
    labelCanvas(canvas, { title: spec.title, summary: "Loading." }, canvas.id + "-summary");
  }

  // ---- Rank table contract (#137 scope 3, used by #217) ---------------------
  //
  // Headers marked data-sort="number|text" become buttons. Activating one
  // sorts tbody rows by each cell's data-value (falling back to its text),
  // sets aria-sort on that header and removes it from the others. Rows with a
  // missing value always sort last, in both directions, so "no value" never
  // masquerades as the smallest number.
  function sortable(table, opts) {
    if (!table || table._defiSortable) return table;
    opts = opts || {};
    table._defiSortable = true;
    var ths = Array.prototype.slice.call(table.querySelectorAll("thead th[data-sort]"));
    ths.forEach(function (th) {
      var label = th.innerHTML;
      th.innerHTML = '<button type="button" class="defi-sort">' + label +
        '<span class="defi-sort__dir" aria-hidden="true"></span></button>';
      th.querySelector("button").addEventListener("click", function () {
        var cur = th.getAttribute("aria-sort");
        var dir = cur === "ascending" ? "descending" : cur === "descending" ? "ascending"
          : (th.getAttribute("data-sort-first") || "ascending");
        sortBy(table, th, dir);
        if (opts.onSort) opts.onSort(th, dir);
        var S = root.DefiStatus;
        if (S && S.announce) S.announce(table.closest("[data-defi-view]") || table.ownerDocument.body,
          "Sorted by " + th.textContent.trim() + ", " + dir + ".");
      });
    });
    var initial = table.querySelector("thead th[aria-sort]");
    if (initial) sortBy(table, initial, initial.getAttribute("aria-sort"));
    return table;
  }

  function sortBy(table, th, dir) {
    var idx = Array.prototype.indexOf.call(th.parentElement.children, th);
    var numeric = th.getAttribute("data-sort") === "number";
    var tbody = table.tBodies[0];
    var rows = Array.prototype.slice.call(tbody.rows);
    var key = function (tr) {
      var cell = tr.children[idx];
      if (!cell) return null;
      var raw = cell.hasAttribute("data-value") ? cell.getAttribute("data-value") : null;
      if (raw === null || raw === "") return null;
      return numeric ? Number(raw) : raw.toLowerCase();
    };
    rows.sort(function (a, b) {
      var x = key(a), y = key(b);
      if (x === null && y === null) return 0;
      if (x === null) return 1;
      if (y === null) return -1;
      var c = numeric ? x - y : (x < y ? -1 : x > y ? 1 : 0);
      return dir === "descending" ? -c : c;
    });
    rows.forEach(function (r) { tbody.appendChild(r); });
    Array.prototype.forEach.call(th.parentElement.children, function (h) {
      if (h !== th) h.removeAttribute("aria-sort");
    });
    th.setAttribute("aria-sort", dir);
  }

  // A chart that could not be drawn (library missing or construction threw):
  // hide its blank canvas and open the table that carries the same values.
  function fallback(canvas) {
    if (!canvas) return;
    canvas.style.display = "none";
    var host = document.querySelector('[data-chart-table-for="' + canvas.id + '"]');
    var btn = host && host.querySelector(".defi-chart-data__toggle");
    if (btn && btn.getAttribute("aria-expanded") !== "true") btn.click();
  }

  root.DefiChartTable = { attach: attach, fallback: fallback, loading: loading, sortable: sortable, sortBy: sortBy, fmtNum: fmtNum, utc: utc };
})(typeof window !== "undefined" ? window : globalThis);
