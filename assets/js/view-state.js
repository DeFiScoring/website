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
 *   DefiViewState.SCHEMAS            screens that exist (a view opens them)
 *   DefiViewState.PROPOSED_SCHEMAS   parameter schemas for screens not built
 *                                    yet; canonical() validates them, open()
 *                                    and href() give no link
 *
 * `pinnable: false` screens have no snapshot to pin (portfolio exposure is
 * computed from the user's current holdings; a watchlist is a live list).
 * A pinned view of such a screen opens live and says so. `required` keys are
 * reported in `missing` when absent; the screen then shows its own empty
 * state rather than a guess.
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
  var PRT = /^prt_[A-Za-z0-9_-]{1,64}$/;
  var SCHEMAS = {
    index: {
      path: "/research/", version: 2,
      keys: {
        cohort: { values: ["fungible", "nft", "rwa", "rwa-distributed", "rwa-represented"], default: "fungible" },
        as_of: { pattern: DATE, pin: true },
        class: { pattern: /^[a-z_-]{2,32}$/ },
        chain: { pattern: /^[a-z0-9-]{3,8}:[-_a-zA-Z0-9]{1,32}$/ },
        band: { values: ["low", "moderate", "elevated", "high", "severe", "none"] },
        status: { values: ["rated", "partially_assessed", "withheld", "pending_review", "not_published"] },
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
    // /research/portfolio/ (#224, #231): the keys portfolio-analysis.js reads
    // from the URL and passes to /api/v1/portfolios/{id}/analysis.
    portfolio_exposure: {
      path: "/research/portfolio/", version: 1, pinnable: false,
      keys: {
        id: { pattern: PRT, required: true },
        scenario: { values: ["peg_loss", "liquidity_withdrawal", "oracle_interruption"] },
        asset_id: { pattern: ID },
        discount: { pattern: /^(?:0(?:\.\d{1,6})?|1(?:\.0{1,6})?)$/ },
        as_of: { pattern: DATE },
        depth: { pattern: /^[1-9]\d{0,2}$/ },
      },
      transient: ["view"],
      migrations: {},
    },
    // /research/watchlists/ (#226) reads no URL parameters today: a saved
    // view of it is a named link. Keys are added with a version bump when the
    // screen gains filters.
    watchlist: {
      path: "/research/watchlists/", version: 1, pinnable: false,
      keys: {},
      transient: ["view"],
      migrations: {},
    },
    // Portfolio pin (#233): a stored look-through run, not a date. The screen
    // path is the same as portfolio_exposure; this kind is the pinned-run
    // contract. The exposure kind above stays non-pinnable.
    portfolio: {
      path: "/research/portfolio/", version: 1, pin: { key: "run", stored: "pinned_snapshot_id" },
      keys: {
        id: { pattern: PRT },
        run: { pattern: /^lkt_[0-9a-f]{32}$/, pin: true },
        scenario: { values: ["peg_loss", "liquidity_withdrawal", "oracle_interruption"] },
        asset_id: { pattern: ID },
        discount: { pattern: /^(?:0(?:\.\d{1,6})?|1(?:\.0{1,6})?)$/ },
        as_of: { pattern: DATE },
        depth: { pattern: /^[1-9]\d{0,2}$/ },
      },
      transient: ["view"],
      migrations: {},
    },
  };

  // Screens not built yet. The keys follow the API each screen would call,
  // so a server can validate saved parameters before the page exists.
  var PROPOSED_SCHEMAS = {
    // Look-through concentration (#230): lookthrough.js concentration(result, by).
    concentration: {
      path: null, version: 1, pinnable: false, screen: "not built (#230)",
      keys: {
        id: { pattern: PRT, required: true },
        by: { values: ["underlying", "issuer", "custodian", "class", "chain", "bridge"], default: "underlying" },
      },
      transient: ["view"],
      migrations: {},
    },
    // Incident queue (#232): the GET /api/v1/review/incidents parameters
    // (reviewer-list.js, PR #836) that make sense to save. Cursor and limit
    // are paging, so they are transient.
    incident_queue: {
      path: null, version: 1, pinnable: false, screen: "not built (#232)",
      keys: {
        status: { set: true, values: ["open", "acknowledged", "dispositioned", "reopened"] },
        severity: { set: true, values: ["info", "warning", "critical"] },
        subject_type: { set: true, values: ["asset", "deployment", "collection", "entity", "protocol", "other"] },
        class: { pattern: /^[a-z][a-z0-9_]{0,40}$/ },
        attribution: { set: true, values: ["complete", "partial", "unavailable", "none"] },
        assignee: { pattern: /^[A-Za-z0-9_.:-]{1,80}$/ },
        min_age_ms: { pattern: /^\d{1,15}$/ },
        sort: { values: ["-opened_at", "opened_at", "-last_event_at", "-severity"], default: "-opened_at" },
      },
      transient: ["view", "cursor", "limit"],
      migrations: {},
    },
    // Review queue (#235): the keys match parseItemQuery. A work queue is not
    // a snapshot. Its page is not built, so a saved view has no link yet.
    review_queue: {
      path: null, version: 1, pin: null, pinnable: false, screen: "not built yet",
      keys: {
        type: { set: true, values: ["evidence_review_due", "override_expiring", "correction_request",
          "reconciliation_finding", "withheld_missing_fact", "model_card_review_due", "model_monitoring_breach"] },
        state: { set: true, values: ["open", "claimed", "resolved", "dismissed"], default: ["claimed", "open"] },
        subject_id: { pattern: /^[A-Za-z0-9_.:-]{1,80}$/ },
        holder: { pattern: /^[A-Za-z0-9_.:-]{1,80}$/ },
        overdue: { values: ["true", "false"] },
        sort: { values: ["age", "due"], default: "age" },
      },
      transient: ["view", "cursor", "limit"],
      migrations: {},
    },
  };

  function schema(kind) {
    var s = SCHEMAS[kind] || PROPOSED_SCHEMAS[kind];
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
    var missing = Object.keys(s.keys).filter(function (k) { return s.keys[k].required && ordered[k] == null; });
    return { params: ordered, string: parts.join("&"), dropped: dropped, missing: missing };
  }

  function href(kind, params) {
    var c = canonical(kind, params), s = schema(kind);
    return s.path == null ? null : s.path + (c.string ? "?" + c.string : "");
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
    var s = schema(kind);
    var m = migrate(kind, view.params || {}, view.params_schema_version);
    var p = Object.assign({}, m.params), notes = m.notes.slice();
    if (s.pin === null) {
      if (view.pin_mode === "pinned") notes.push("This screen shows live work, not a snapshot; the view opens with the current queue.");
    } else if (s.pin) {
      if (view.pin_mode === "live") delete p[s.pin.key];
      else if (view[s.pin.stored]) p[s.pin.key] = view[s.pin.stored];
    } else if (s.pinnable === false) {
      if (view.pin_mode === "pinned") notes.push("This screen has no snapshot to pin, so the view opens on current data.");
    } else if (view.pin_mode === "live") delete p.as_of;
    else if (view.pinned_as_of) p.as_of = view.pinned_as_of;
    var c = canonical(kind, p);
    var pinKey = s.pin ? s.pin.key : (s.pin !== null && s.pinnable !== false ? "as_of" : null);
    if (view.pin_mode === "pinned" && pinKey && !c.params[pinKey]) {
      notes.push(pinKey === "run"
        ? "This view has no valid pinned run. Choose a run or open current data."
        : "This view is pinned but has no valid snapshot date. Open it on current data or choose a snapshot.");
      return { href: null, params: c.params, notes: notes, dropped: c.dropped, missing: c.missing };
    }
    if (s.path == null) notes.push("This screen is not available yet; the view's filters are kept.");
    return { href: s.path == null ? null : s.path + (c.string ? "?" + c.string : ""), params: c.params, notes: notes, dropped: c.dropped, missing: c.missing };
  }

  root.DefiViewState = { SCHEMAS: SCHEMAS, PROPOSED_SCHEMAS: PROPOSED_SCHEMAS, canonical: canonical, fromSearch: fromSearch, href: href, equal: equal, migrate: migrate, open: open };
})(typeof window !== "undefined" ? window : globalThis);
