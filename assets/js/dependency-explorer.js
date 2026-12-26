/* DeFi Scoring – dependency-explorer.js
 *
 * Table-first dependency explorer (#518) at /research/dependencies/.
 *   ?subject=ast_…[&direction=down|up|both][&depth=1..4][&as_of=YYYY-MM-DD][&kinds=a,b]
 *   ?subjects=ast_…,ast_…   (shared dependencies of a set)
 * It only renders. The answers are the server's: worker/lib/dependency-view.js
 * (contract docs/data-contracts/dependencies.md, "Queries (#518)", 1.0.0).
 *
 * Proposed routes it calls through assets/js/api-client.js (DefiApi, v1 envelope,
 * no credentials). Both are PENDING there until S03 wires them, so the page says
 * "not available yet", leaves its form hidden and makes no request:
 *   GET /api/v1/subjects/{type}/{id}/dependencies?…   (accessor: dependencies)
 *   GET /api/v1/dependencies/shared?subjects=…        (accessor: sharedDependencies)
 *
 * Rules the view keeps:
 * - A nested list and a table at every width; the table is the full record
 *   (source and as-of on every row). There is no drawing yet; if one is
 *   added, this table stays as its equivalent.
 * - The fixed copy is shown first: absence of an edge is not absence of a
 *   dependency.
 * - Indicators are counts and sums, headed as such. No score, rating,
 *   probability or loss is shown or implied.
 * - Disputed edges and edges past review are labelled in the row, not hidden.
 * - A cycle is shown once and marked "not followed".
 * No browser storage is written.
 */
(function (root) {
  "use strict";

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function day(iso) { return iso ? String(iso).slice(0, 10) : "unknown"; }

  var KIND = {
    priced_by: "priced by", collateralised_by: "collateralised by", governed_by: "governed by", settles_on: "settles on",
    depends_on: "depends on", wraps: "wraps", receipt_of: "receipt of", bridged_from: "bridged from",
    issued_by: "issued by", custodied_by: "custodied by", underlying_of: "has underlying",
  };
  var DEP_TYPE = { bridge: "bridge", custodian: "custodian", sequencer: "sequencer", upstream_protocol: "upstream protocol", issuer: "issuer", oracle: "oracle" };
  var TYPE = { asset: "Asset", collection: "Chain or collection", deployment: "Deployment", entity: "Entity", protocol: "Protocol" };
  var STATE = { current: "Current", closed: "Closed later", disputed: "Disputed" };
  var CRIT = { required: "Required", substitutable: "Substitutable", unknown: "Not stated" };
  var REASON = {
    disputed_edges: "Some edges are disputed. They are listed and marked.",
    edges_past_review: "Some edges are past their review date. They are listed and marked.",
    rows_refused_by_the_view: "Some recorded rows failed validation and are left out.",
    step_limit_hit: "The query stopped at its step limit. Narrow it with a smaller depth or an edge-kind filter.",
  };

  function kindText(e) { return (KIND[e.kind] || e.kind) + (e.dependency_type ? " (" + (DEP_TYPE[e.dependency_type] || e.dependency_type) + ")" : ""); }
  function idCell(id) { return '<span class="rs-id">' + esc(id) + "</span>"; }
  function flags(e, inStateCell) {
    var f = [];
    if (e.state === "disputed" && !inStateCell) f.push('<span class="dx-flag" data-flag="disputed">Disputed</span>');
    if (e.review === "due") f.push('<span class="dx-flag" data-flag="review-due">Past review</span>');
    if (e.inferred) f.push('<span class="dx-flag" data-flag="inferred">Inferred</span>');
    if (e.closes_cycle) f.push('<span class="dx-flag" data-flag="cycle">Cycle, not followed</span>');
    return f.join(" ");
  }
  /* ---------- subject answer ---------- */

  // Nested list: from the subject, each direction, following the returned edges.
  function tree(body, dir) {
    var edges = body.edges.filter(function (e) { return e.direction === dir; });
    var from = dir === "down" ? "holder" : "target", to = dir === "down" ? "target" : "holder";
    function children(id, path) {
      var out = edges.filter(function (e) { return e[from] === id; });
      if (!out.length) return "";
      return "<ul>" + out.map(function (e) {
        var next = e[to];
        var looped = path.indexOf(next) >= 0;
        return '<li data-edge="' + esc(e.key) + '">' + (dir === "down" ? esc(kindText(e)) + " " : "relied on by ") + idCell(next) +
          (dir === "up" ? " (" + esc(kindText(e)) + ")" : "") + (flags(e) ? " " + flags(e) : "") +
          (looped ? "" : children(next, path.concat(next))) + "</li>";
      }).join("") + "</ul>";
    }
    var inner = children(body.subject.id, [body.subject.id]);
    return inner ? '<div class="dx-tree" data-view="list" data-direction="' + dir + '">' + inner + "</div>" : "";
  }

  function edgeTable(body) {
    return '<div data-view="table">' + root.DefiTable.html({
      id: "dx-edges",
      className: "rs-table dx-table",
      caption: { title: "Every edge returned, with its source and as-of date", note: "Read each row as: the first party relies on the second." },
      complete: true,
      rows: body.edges,
      rowAttrs: function (e) { return { "data-edge": e.key, "data-direction": e.direction, "data-state": e.state }; },
      columns: [
        { key: "direction", label: "Direction", cell: function (e) { return e.direction === "down" ? "Relies on" : "Dependent"; } },
        { key: "hop", label: "Hop", quantity: "count", value: function (e) { return e.hop; } },
        { key: "holder", label: "Relies", cell: function (e) { return idCell(e.holder); } },
        { key: "edge", label: "Edge", cell: function (e) { return esc(kindText(e)) + (e.read_reversed ? '<span class="rs-sub">recorded as ' + esc(e.kind) + ", read in reverse</span>" : ""); } },
        { key: "target", label: "Relies on", cell: function (e) { return idCell(e.target); } },
        { key: "state", label: "State", cell: function (e) { return esc(STATE[e.state] || e.state) + (flags(e, true) ? " " + flags(e, true) : ""); } },
        { key: "criticality", label: "Criticality", cell: function (e) { return esc(CRIT[e.criticality] || e.criticality) + (e.criticality_reason ? '<span class="rs-sub">' + esc(e.criticality_reason) + "</span>" : ""); } },
        { key: "exposure", label: "Exposure", cell: function (e) { return e.exposure ? esc(e.exposure.amount) + " " + esc(e.exposure.unit) : "Not recorded"; } },
        { key: "source", label: "Source", cell: function (e) { return '<span class="rs-sub">' + esc(e.source) + "</span>"; } },
        { key: "as_of", label: "As of", cell: function (e) { return esc(day(e.as_of)); } },
      ],
    }) + "</div>";
  }

  function counts(body) {
    var i = body.indicators;
    if (!i) return "";
    var dv = i.dependent_value;
    var dvText = !dv ? "Not requested"
      : dv.value == null ? (dv.reason === "mixed_units" ? "No sum: dependents are published in different units" : "No published capitalization for the dependents")
      : esc(dv.value) + " " + esc(dv.unit) + (dv.missing && dv.missing.length ? '<span class="rs-sub">' + dv.missing.length + " dependent" + (dv.missing.length === 1 ? "" : "s") + " without published capitalization left out</span>" : "");
    var sole = (i.sole_of_kind || []).filter(function (x) { return x.sole; });
    return '<section class="dx-counts" aria-labelledby="dx-counts-h"><h2 id="dx-counts-h">Counts</h2>' +
      '<p class="rs-sub" data-copy="indicators">' + esc(body.copy.indicators) + "</p>" +
      '<dl class="rs-strip">' +
      "<div><dt>Direct dependencies</dt><dd data-count=\"direct_dependencies\">" + esc(i.direct_dependencies) + "</dd></div>" +
      "<div><dt>Direct dependents</dt><dd data-count=\"direct_dependents\">" + esc(i.direct_dependents) + "</dd></div>" +
      "<div><dt>Published capitalization of direct dependents</dt><dd data-count=\"dependent_value\">" + dvText + "</dd></div>" +
      "<div><dt>Only recorded one of its kind</dt><dd data-count=\"sole_of_kind\">" +
      (sole.length ? sole.map(function (x) { return esc(KIND[x.kind] || x.kind) + " " + idCell(x.target); }).join("; ") : "None") + "</dd></div></dl></section>";
  }

  function notices(body) {
    var n = [];
    if (body.historical) n.push('<p class="dx-note" data-note="historical">Historical view: edges in force on ' + esc(day(body.as_of)) + ". Later changes are not shown.</p>");
    if (body.freshness && body.freshness.stale) n.push('<p class="dx-note" data-note="stale">Stale: the registry was last written on ' + esc(day(body.freshness.recorded_at)) + ". Newer edges may be missing.</p>");
    (body.partial_reasons || []).forEach(function (r) { n.push('<p class="dx-note" data-note="partial" data-reason="' + esc(r) + '">' + esc(REASON[r] || r) + "</p>"); });
    var g = body.guards || {};
    if (g.depth_limit_hit) n.push('<p class="dx-note" data-note="depth-limit">More edges lie beyond depth ' + esc(body.depth.requested) +
      (body.depth.requested < body.depth.max ? ". Raise the depth (up to " + esc(body.depth.max) + ") to see them." : ", the published maximum. They are not shown.") + "</p>");
    (g.cycles || []).forEach(function (c) { n.push('<p class="dx-note" data-note="cycle">Cycle shown and broken: ' + c.map(esc).join(" → ") + ". The closing edge is listed and not followed.</p>"); });
    return n.join("");
  }

  function header(body) {
    var dirText = { down: "What it relies on", up: "What relies on it", both: "Both directions" }[body.direction] || body.direction;
    return '<p class="dx-copy" data-copy="recorded">' + esc(body.copy.recorded) + "</p>" +
      '<dl class="rs-strip dx-meta"><div><dt>Subject</dt><dd>' + idCell(body.subject.id) + '<span class="rs-sub">' + esc(TYPE[body.subject.type] || body.subject.type) + "</span></dd></div>" +
      "<div><dt>Direction</dt><dd>" + esc(dirText) + "</dd></div>" +
      "<div><dt>Depth</dt><dd>" + esc(body.depth.requested) + " of " + esc(body.depth.max) + "</dd></div>" +
      "<div><dt>As of</dt><dd>" + esc(day(body.as_of)) + '<span class="rs-sub">view ' + esc(body.view_version) + "</span></dd></div></dl>";
  }

  /** Subject answer (state computed, partial or none_recorded) → html. Pure. */
  function render(body) {
    var h = '<div data-dx-state="' + esc(body.state) + '">' + header(body) + notices(body);
    if (body.state === "none_recorded") {
      return h + '<p data-empty="none-recorded">No dependencies are recorded for this subject in this direction as of ' + esc(day(body.as_of)) + ". That does not mean it has none.</p>" + counts(body) + "</div>";
    }
    var dirs = body.direction === "both" ? ["down", "up"] : [body.direction];
    return h + '<section aria-labelledby="dx-list-h"><h2 id="dx-list-h">Nested list</h2>' +
      dirs.map(function (d) { var t = tree(body, d); return t ? "<h3>" + (d === "down" ? "Relies on" : "Relied on by") + "</h3>" + t : ""; }).join("") + "</section>" +
      '<section aria-labelledby="dx-table-h"><h2 id="dx-table-h">All edges</h2>' + edgeTable(body) + "</section>" + counts(body) + "</div>";
  }

  /** Shared answer → html. Pure. */
  function renderShared(body) {
    var edgeBy = {};
    (body.edges || []).forEach(function (e) { edgeBy[e.key] = e; });
    var h = '<div data-dx-state="' + esc(body.state) + '" data-dx-kind="shared"><p class="dx-copy" data-copy="recorded">' + esc(body.copy.recorded) + "</p>" +
      '<p>Members: ' + body.subjects.map(idCell).join(", ") + "</p>";
    if (body.state === "none_recorded") return h + '<p data-empty="none-recorded">No recorded dependency is shared by two or more of these subjects. That does not mean they share none.</p></div>';
    var table = root.DefiTable.html({
      id: "dx-shared",
      className: "rs-table",
      caption: { title: "Dependencies recorded for two or more members, with each member's path" },
      complete: true,
      rows: body.shared,
      rowAttrs: function (s) { return { "data-shared": s.id }; },
      columns: [
        { key: "id", label: "Dependency", rowHeader: true, cell: function (s) { return idCell(s.id) + '<span class="rs-sub">' + esc(TYPE[s.type] || s.type) + "</span>"; } },
        { key: "member_count", label: "Members", quantity: "count", value: function (s) { return s.member_count; } },
        { key: "paths", label: "Paths", cell: function (s) {
          return '<ul class="dx-paths">' + s.members.map(function (m) {
            return "<li>" + m.paths.map(function (p) {
              return p.nodes.map(function (id, i) { return (i ? " " + esc(kindText(edgeBy[p.edges[i - 1]] || {})) + " " : "") + idCell(id); }).join("");
            }).join("<br>") + "</li>";
          }).join("") + "</ul>";
        } },
        { key: "sources", label: "Sources", cell: function (s) {
          return s.members.map(function (m) { return m.paths.map(function (p) { return p.edges.map(function (k) { var e = edgeBy[k] || {}; return '<span class="rs-sub">' + esc(e.source) + ", " + esc(day(e.as_of)) + "</span>"; }).join(""); }).join(""); }).join("");
        } },
      ],
    });
    return h + '<div data-view="table">' + table + "</div></div>";
  }

  root.DefiDependencies = { render: render, renderShared: renderShared, kindText: kindText, KIND: KIND, REASON: REASON };

  /* ---------------- page ---------------- */
  var doc = root.document;
  var view = doc && doc.getElementById("dependency-explorer");
  var S = root.DefiStatus;
  if (!view || !S || !root.DefiApi) return;
  var body = doc.getElementById("dx-body");
  var q = new URLSearchParams(root.location.search);
  var ID = /^(ast|col|dep|ent|prt)_[0-9a-hjkmnp-tv-z]{1,26}$/;
  var TYPE_PATH = { ast: "asset", col: "collection", dep: "deployment", ent: "entity", prt: "protocol" };
  var api = root.DefiApi.create({ mode: "live", base: (root.DEFI_API_BASE || "") });
  function say(m) { S.announce(view, m); }
  // Without its route the page has nothing to ask. It says so at once, for any
  // address, instead of taking an id that it cannot look up.
  function served(shared) { return !(root.DefiApi.PENDING || {})[shared ? "/api/v1/dependencies/shared" : "/api/v1/subjects/{type}/{id}/dependencies"]; }
  function form(subject) {
    var f = doc.getElementById("dx-form");
    if (!f) return;
    f.hidden = !served(false);
    ["direction", "depth", "as_of", "kinds"].forEach(function (k) { var el = f.elements[k]; if (el && q.get(k)) el.value = q.get(k); });
    if (subject && f.elements.subject) f.elements.subject.value = subject;
  }
  function pick(keys) { var o = {}; keys.forEach(function (k) { if (q.get(k)) o[k] = q.get(k); }); return o; }

  async function load() {
    var subjects = (q.get("subjects") || "").split(",").filter(Boolean);
    var subject = q.get("subject") || "";
    if (!served(subjects.length)) {
      body.removeAttribute("aria-busy");
      body.innerHTML = S.block("unavailable", { title: "Dependencies", detail: "This view is not available yet, so no dependencies were looked up.",
        rely: "Asset pages and ratings are not affected.", action: { label: "Back to the asset index", href: "/research/" } });
      say("Dependencies are not available yet.");
      return;
    }
    form(subject);
    if (!subject && !subjects.length) {
      body.removeAttribute("aria-busy");
      body.innerHTML = S.block("empty", { title: "Dependencies", detail: "No subject chosen. Enter an asset, protocol, deployment or entity id to see its recorded dependencies. No sample graph is shown." });
      say("No subject chosen.");
      return;
    }
    if (!subjects.length && !ID.test(subject)) {
      body.removeAttribute("aria-busy");
      body.innerHTML = S.block("error", { title: "Dependencies", detail: "This is not a subject id. Ids look like ast_…, prt_…, dep_…, ent_… or col_…." });
      say("Request not valid.");
      return;
    }
    S.render(body, "loading", { title: "Dependencies", view: view });
    var r = subjects.length
      ? await api.sharedDependencies(Object.assign({ subjects: subjects.join(",") }, pick(["as_of"])))
      : await api.dependencies(TYPE_PATH[subject.slice(0, 3)], subject, pick(["direction", "depth", "as_of", "kinds"]));
    body.removeAttribute("aria-busy");
    if (!r.ok) {
      var k = r.error.kind;
      if (k === "not_found") {
        body.innerHTML = S.block("empty", { title: "Subject not found", detail: "There is no published subject with this id. Check the id; nothing is shown for an unknown subject." });
        say("Subject not found.");
      } else if (k === "invalid") {
        body.innerHTML = S.block("error", { title: "Dependencies", detail: "This request could not be read: " + r.error.message + "." });
        say("Request not valid.");
      } else {
        body.innerHTML = S.block("unavailable", { title: "Dependencies",
          missing: "The dependency service did not answer (" + (r.error.httpStatus || k) + ").",
          rely: "Asset pages and ratings are not affected.", action: { label: "Try again", href: root.location.href } });
        say("Dependencies unavailable.");
      }
      return;
    }
    var b = r.data;
    body.innerHTML = subjects.length ? renderShared(b) : render(b);
    say(subjects.length
      ? (b.state === "none_recorded" ? "No shared dependencies recorded." : b.shared.length + " shared dependenc" + (b.shared.length === 1 ? "y" : "ies") + " recorded.")
      : (b.state === "none_recorded" ? "No dependencies recorded." : b.edges.length + " edge" + (b.edges.length === 1 ? "" : "s") + " recorded" + (b.state === "partial" ? "; partial." : ".")));
  }
  load();
})(typeof window !== "undefined" ? window : globalThis);
