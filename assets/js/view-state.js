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
 * order is meaningful) and drop duplicates; set values (filters where order
 * means nothing, such as statuses) are sorted. So equal filters in any order
 * give the same string.
 *
 * Pinning: each schema says what a pinned view fixes (`pin`):
 *   index, compare, watchlist  `as_of`, the research snapshot date (view.pinned_as_of)
 *   portfolio                  `run`, a stored look-through run id `lkt_…`
 *                              (view.pinned_snapshot_id). The run fixes the
 *                              positions, the price snapshot and the registry
 *                              version, so a pinned portfolio view shows the
 *                              exposure exactly as computed then. Live = the
 *                              latest run. A run no longer kept is the
 *                              server's 410 snapshot_not_retained, as for
 *                              dates.
 *   incident_queue, review_queue  none: a work queue is live state. A view
 *                              saved as pinned opens live, with a notice.
 *
 * Transient keys (page, the compare tray, the view marker) are never saved
 * and are dropped without a notice. Unknown or invalid keys are dropped and
 * listed so the screen can say so.
 */
(function (root) {
  "use strict";
  var DATE = /^\d{4}-\d{2}-\d{2}$/;
  var ID = /^ast_[0-9a-z]{26}$/;
  var USER = /^[A-Za-z0-9_.:-]{1,80}$/;
  var BANDS = ["low", "moderate", "elevated", "high", "severe", "none"];
  var RATING_STATUS = ["rated", "partially_assessed", "withheld", "pending_review"];
  var AS_OF_PIN = { key: "as_of", stored: "pinned_as_of" };
  var SCHEMAS = {
    index: {
      path: "/research/", version: 2, pin: AS_OF_PIN,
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
      path: "/research/compare/", version: 1, pin: AS_OF_PIN,
      keys: {
        ids: { list: true, pattern: ID, maxItems: 4 },
        as_of: { pattern: DATE, pin: true },
      },
      transient: ["view"],
      migrations: {},
    },
    // #226: one of the user's asset lists, optionally narrowed by band and status.
    watchlist: {
      path: "/research/watchlists/", version: 1, pin: AS_OF_PIN,
      keys: {
        list: { pattern: /^awl_[a-z0-9_]{1,60}$/ },
        as_of: { pattern: DATE, pin: true },
        band: { set: true, values: BANDS },
        status: { set: true, values: RATING_STATUS },
      },
      transient: ["view"],
      migrations: {},
    },
    // #224/#230/#231: exposure, look-through and concentration are one screen;
    // scenario parameters are the ones the page passes to the analysis API.
    portfolio: {
      path: "/research/portfolio/", version: 1, pin: { key: "run", stored: "pinned_snapshot_id" },
      keys: {
        id: { pattern: /^prt_[A-Za-z0-9_-]{1,64}$/ },
        run: { pattern: /^lkt_[0-9a-f]{32}$/, pin: true },
        scenario: { values: ["peg_loss", "liquidity_withdrawal", "oracle_interruption"] },
        asset_id: { pattern: ID },
        discount: { pattern: /^(0(\.\d{1,6})?|1(\.0{1,6})?)$/ },
      },
      transient: ["view"],
      migrations: {},
    },
    // #232: the reviewer incident queue; keys and values are the ones
    // worker/lib/reviewer-list.js parseIncidentQuery accepts (a test checks).
    // Proposed page path; the list route is S03's.
    incident_queue: {
      path: "/research/review/incidents/", version: 1, pin: null,
      keys: {
        status: { set: true, values: ["open", "acknowledged", "dispositioned", "reopened"] },
        severity: { set: true, values: ["info", "warning", "critical"] },
        subject_type: { set: true, values: ["asset", "deployment", "collection", "entity", "protocol", "other"] },
        class: { pattern: /^[a-z][a-z0-9_]{0,40}$/ },
        attribution: { set: true, values: ["complete", "partial", "unavailable", "none"] },
        assignee: { pattern: USER },
        min_age_ms: { pattern: /^\d{1,15}$/ },
        sort: { values: ["-opened_at", "opened_at", "-last_event_at", "-severity"], default: "-opened_at" },
      },
      transient: ["view", "cursor", "limit"],
      migrations: {},
    },
    // #235: the research review queue; keys and values as parseItemQuery.
    review_queue: {
      path: "/research/review/queue/", version: 1, pin: null,
      keys: {
        type: { set: true, values: ["evidence_review_due", "override_expiring", "correction_request",
          "reconciliation_finding", "withheld_missing_fact", "model_card_review_due"] },
        state: { set: true, values: ["open", "claimed", "resolved", "dismissed"], default: ["claimed", "open"] },
        subject_id: { pattern: USER },
        holder: { pattern: USER },
        overdue: { values: ["true", "false"] },
        sort: { values: ["age", "due"], default: "age" },
      },
      transient: ["view", "cursor", "limit"],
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
      if (spec.set) {
        var got = {}, vals = (Array.isArray(raw) ? raw : String(raw).split(",")).map(function (x) { return String(x).trim(); }).filter(function (x) {
          if (!x || got[x]) return false; got[x] = true; return true; });
        var badSet = vals.filter(function (x) { return spec.values.indexOf(x) < 0; });
        vals = vals.filter(function (x) { return spec.values.indexOf(x) >= 0; }).sort();
        if (badSet.length) dropped.push({ key: k, reason: "invalid", value: badSet.join(",") });
        if (!vals.length || (spec.default && vals.join(",") === spec.default.slice().sort().join(","))) return;
        out[k] = vals;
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
  // Live views never carry the pin key; pinned views always carry the stored
  // pin (as_of for snapshot screens, the look-through run for a portfolio).
  // A screen without snapshots opens live, and says so.
  function open(kind, view) {
    var s = schema(kind);
    var m = migrate(kind, view.params || {}, view.params_schema_version);
    var p = Object.assign({}, m.params), notes = m.notes.slice();
    if (!s.pin) {
      if (view.pin_mode === "pinned") notes.push("This screen shows live work, not a snapshot; the view opens with the current queue.");
    } else if (view.pin_mode === "live") {
      delete p[s.pin.key];
    } else if (view[s.pin.stored]) {
      p[s.pin.key] = view[s.pin.stored];
    }
    var c = canonical(kind, p);
    return { href: s.path + (c.string ? "?" + c.string : ""), params: c.params, notes: notes, dropped: c.dropped };
  }

  root.DefiViewState = { SCHEMAS: SCHEMAS, canonical: canonical, fromSearch: fromSearch, href: href, equal: equal, migrate: migrate, open: open };
})(typeof window !== "undefined" ? window : globalThis);
