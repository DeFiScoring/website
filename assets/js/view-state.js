/* DeFi Scoring – view-state.js
 *
 * Screen parameters for saved views (#233): parse, validate, canonicalise,
 * serialise and migrate. Pure: no fetch, no storage. The URL stays the source
 * of truth; a saved view is { kind, params, schema version, pin mode }.
 *
 *   DefiViewState.canonical(kind, params)   → { params, string, dropped[] }
 *   DefiViewState.fromSearch(kind, search)  → params (all keys, unvalidated)
 *   DefiViewState.href(kind, params)        → the screen URL for these params
 *   DefiViewState.migrate(kind, params, v)  → { params, version, notes[] }
 *   DefiViewState.open(kind, view)          → { href, notes[], dropped[] }
 *   DefiViewState.equal(kind, a, b)
 *   DefiViewState.SCHEMAS
 *
 * Canonical form: schema keys only, in schema order; values trimmed and
 * validated; defaults removed; list values keep their order (the compare
 * order is meaningful) and drop duplicates. So equal filters in any order
 * give the same string.
 *
 * Transient keys (page, the compare tray, the view marker) are never saved
 * and are dropped without a notice. Unknown or invalid keys are dropped and
 * listed so the screen can say so.
 */
(function (root) {
  "use strict";
  var DATE = /^\d{4}-\d{2}-\d{2}$/;
  var ID = /^ast_[0-9a-z]{26}$/;
  var SCHEMAS = {
    index: {
      path: "/research/", version: 2,
      keys: {
        cohort: { values: ["fungible", "nft"], default: "fungible" },
        as_of: { pattern: DATE, pin: true },
        class: { pattern: /^[a-z_]{2,32}$/ },
        band: { values: ["low", "moderate", "elevated", "high", "severe", "none"] },
        status: { values: ["rated", "partially_assessed", "withheld", "pending_review"] },
        q: { max: 80 },
        sort: { values: ["rank", "-rank", "name", "-name", "severity", "-severity"], default: "rank" },
      },
      transient: ["page", "compare", "view"],
      // v1 → v2: `rating_band` became `band`; sorts were words with _desc.
      migrations: {
        1: function (p, notes) {
          if (p.rating_band != null) { p.band = p.rating_band; delete p.rating_band; notes.push("The filter “rating_band” is now “band”."); }
          if (typeof p.sort === "string" && /_desc$/.test(p.sort)) { var s = p.sort; p.sort = "-" + s.replace(/_desc$/, ""); notes.push("Sort “" + s + "” is now “" + p.sort + "”."); }
          return p;
        },
      },
    },
    compare: {
      path: "/research/compare/", version: 1,
      keys: {
        ids: { list: true, pattern: ID, maxItems: 4 },
        as_of: { pattern: DATE, pin: true },
      },
      transient: ["view"],
      migrations: {},
    },
  };

  function schema(kind) {
    var s = SCHEMAS[kind];
    if (!s) throw new TypeError("unknown view kind: " + kind);
    return s;
  }

  function fromSearch(kind, search) {
    schema(kind);
    var p = new URLSearchParams(search || ""), out = {};
    p.forEach(function (v, k) { out[k] = v; });
    return out;
  }

  function canonical(kind, params) {
    var s = schema(kind), out = {}, dropped = [];
    Object.keys(params || {}).forEach(function (k) {
      var raw = params[k];
      if (s.transient.indexOf(k) >= 0) return;
      var spec = s.keys[k];
      if (!spec) { dropped.push({ key: k, reason: "unknown" }); return; }
      if (raw == null || raw === "") return;
      if (spec.list) {
        var seen = {}, list = (Array.isArray(raw) ? raw : String(raw).split(",")).map(function (x) { return String(x).trim(); }).filter(function (x) {
          if (!x || seen[x]) return false; seen[x] = true; return true; });
        var bad = list.filter(function (x) { return spec.pattern && !spec.pattern.test(x); });
        list = list.filter(function (x) { return !spec.pattern || spec.pattern.test(x); });
        if (bad.length) dropped.push({ key: k, reason: "invalid", value: bad.join(",") });
        if (spec.maxItems && list.length > spec.maxItems) { dropped.push({ key: k, reason: "too_many", value: list.slice(spec.maxItems).join(",") }); list = list.slice(0, spec.maxItems); }
        if (list.length) out[k] = list;
        return;
      }
      var v = String(raw).trim();
      if (spec.values && spec.values.indexOf(v) < 0 || spec.pattern && !spec.pattern.test(v) || spec.max && v.length > spec.max) { dropped.push({ key: k, reason: "invalid", value: v }); return; }
      if (spec.default != null && v === spec.default) return;
      out[k] = v;
    });
    // Schema order, so the string does not depend on input order.
    var ordered = {}, parts = [];
    Object.keys(s.keys).forEach(function (k) {
      if (out[k] == null) return;
      ordered[k] = out[k];
      parts.push(encodeURIComponent(k) + "=" + (Array.isArray(out[k]) ? out[k].map(encodeURIComponent).join(",") : encodeURIComponent(out[k])));
    });
    return { params: ordered, string: parts.join("&"), dropped: dropped };
  }

  function href(kind, params) {
    var c = canonical(kind, params);
    return schema(kind).path + (c.string ? "?" + c.string : "");
  }

  function equal(kind, a, b) { return canonical(kind, a).string === canonical(kind, b).string; }

  function migrate(kind, params, version) {
    var s = schema(kind), p = Object.assign({}, params), notes = [], v = Number(version) || s.version;
    if (v > s.version) { notes.push("This view was saved by a newer version of the screen; some filters may not apply."); return { params: p, version: v, notes: notes }; }
    for (; v < s.version; v++) {
      if (!s.migrations[v]) { notes.push("No migration from version " + v + "; filters kept as saved."); continue; }
      p = s.migrations[v](p, notes);
    }
    return { params: p, version: s.version, notes: notes };
  }

  // What opening a saved view does: migrate, canonicalise, apply the pin.
  // Live views never carry an as_of; pinned views always do.
  function open(kind, view) {
    var m = migrate(kind, view.params || {}, view.params_schema_version);
    var p = Object.assign({}, m.params);
    if (view.pin_mode === "live") delete p.as_of;
    else if (view.pinned_as_of) p.as_of = view.pinned_as_of;
    var c = canonical(kind, p);
    return { href: schema(kind).path + (c.string ? "?" + c.string : ""), params: c.params, notes: m.notes, dropped: c.dropped };
  }

  root.DefiViewState = { SCHEMAS: SCHEMAS, canonical: canonical, fromSearch: fromSearch, href: href, equal: equal, migrate: migrate, open: open };
})(typeof window !== "undefined" ? window : globalThis);
