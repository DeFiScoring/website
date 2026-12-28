/* DeFi Scoring – portfolio-analysis.js
 *
 * Read-only portfolio exposure view (#224 frames, code for #229/#230/#231) at
 * /research/portfolio/?id=prt_…  It only renders. The analysis is the
 * server's: session 11's `analyzePortfolio()` (PR #426, contract
 * docs/data-contracts/portfolio-adapter.md, version 1.0.0). Look-through,
 * concentration, pricing and the scenario engine are not re-computed here.
 *
 * Contract it calls (proposed, session 11 / worker owner):
 *   GET /api/v1/portfolios/{id}/analysis[?scenario=&asset_id=&discount=&as_of=&depth=]
 *     200 → the frozen portfolio_analysis payload
 *     401 / 402 → access refusal (DefiAccess)
 *     404 → not found; 422 insufficient_inputs { missing[] } → no numbers
 *   GET /api/v1/portfolios/{id}/lookthrough/runs?limit=&after= → the stored
 *     runs, dates only, read when the list is opened (#233)
 *   GET /api/v1/alerts/rules → chips for rules whose subject is this portfolio
 *
 * Rules the view keeps (from the #224 review by session 11):
 * - The priced figure is a "priced subtotal", never a portfolio total, and it
 *   always states what it excludes.
 * - A failed read shows no value and never zero.
 * - A wrapped or bridged holding is counted once, under its underlying.
 * - Every concentration table shows its denominator line and an opaque row.
 * - Every scenario number has a low–high range and its basis, or "Range not
 *   available: {reason}". The engine's disclaimer is shown as given, first.
 * - A status outside the vocabulary is an error, not a warning colour.
 * - #230 states are named, never implied: all held directly, relationships
 *   unavailable or stale, each cycle (shown, cut, flagged), the depth limit,
 *   issuer or bridge unknown, and a historical as-of.
 * Decimal strings are formatted as strings: no float arithmetic on money.
 * No browser storage is written.
 */
(function (root) {
  "use strict";

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function day(iso) { return iso ? String(iso).slice(0, 16).replace("T", " ") + " UTC" : "unknown"; }

  /* ---------- figures: the shared formatter, DefiTable.fmt (#535) ---------- */
  function round(v, dp) { return root.DefiTable.round(v, dp); }
  function money(v, ccy) { return root.DefiTable.fmt(v, "money", ccy) || "no value"; }
  function pct(share) { return root.DefiTable.fmt(share, "percent") || "no value"; }
  function plural(n, one, many) { return n + " " + (n === 1 ? one : many); }

  /* ---------- vocabulary ---------- */
  // Position (leg) status → [data-status tone, words]. Anything else is an error.
  var STATUS = {
    observed: ["observed", "Priced"],
    observed_zero: ["observed_zero", "Zero balance, verified"],
    stale: ["stale", "Stale price"],
    unpriced: ["insufficient", "No price at the snapshot; left out of the subtotal"],
    unknown_asset: ["insufficient", "Unrecognised contract; left out of the subtotal"],
    unavailable: ["unavailable", "Read failed: no value, not zero"],
    opaque: ["insufficient", "Cannot look through"]
  };
  function statusView(st) {
    var s = words(STATUS, st);
    if (!s) return { tone: "error", text: "Status not recognised", error: true };
    return { tone: s[0], text: s[1] };
  }
  var DIMENSION = { underlying: "By underlying asset", issuer: "By issuer", bridge: "By bridge", chain: "By chain", custodian: "By custodian", "class": "By asset class" };
  // A row whose attribute is not recorded (#230 "issuer unknown", "bridge unknown").
  var UNKNOWN_ROW = { underlying: "Unknown", issuer: "Issuer unknown", bridge: "Bridge unknown", chain: "Chain unknown", custodian: "Custodian unknown", "class": "Class unknown" };
  var METRIC = {
    affected_exposure: "Affected exposure",
    value_change: "Scenario value change",
    concentration_share_before: "Share of priced exposure in the shocked asset, before",
    concentration_share_after: "Share of priced exposure in the shocked asset, after",
    exit_capacity_before: "Exit capacity, before",
    exit_capacity_change: "Change in exit capacity",
    illiquid_exposure_after: "Exposure without exit capacity, after",
    positions_breaching: "Positions below the health factor limit",
    lending_positions_on_feed: "Lending positions that use this feed",
    health_factor_before: "Health factor, before",
    health_factor: "Health factor, after"
  };
  // What a scenario assumes: the names of its parameters, and the values and
  // units that only mean something to the engine.
  var ASSUMPTION = {
    asset_id: "Asset", discount: "Discount", withdrawal_fraction: "Exit depth withdrawn", feed_id: "Price feed",
    mode: "Interruption", deviation: "Deviation", depth: "Exit depth", exit_capacity_sharing: "Use of the exit depth",
    health_factor_threshold: "Health factor limit", debt_held_constant: "Debt value"
  };
  var ASSUMED = {
    deviation: "the feed reads below the market", stale: "the feed stops updating",
    "whole depth available to this subject": "all of it is available to this portfolio", "true": "held constant"
  };
  // What the analysis leaves out: one sentence per code it can send
  // (worker/lib/portfolio-analysis.js), given how many it counts, that says
  // what it means for the figures.
  function held(n, one, many) { return plural(n, "position " + one, "positions " + many); }
  var UNCERTAINTY = {
    unpriced_positions: function (n) { return held(n, "had no price at the snapshot and is", "had no price at the snapshot and are") + " left out of the subtotal"; },
    price_after_as_of: function (n) { return held(n, "was priced only after the as-of time, so it counts", "were priced only after the as-of time, so they count") + " as having no price"; },
    stale_prices: function (n) { return held(n, "has a price older than the allowed age; its", "have a price older than the allowed age; their") + " value is still counted"; },
    unknown_assets: function (n) { return held(n, "is a contract we do not recognise and is", "are contracts we do not recognise and are") + " left out of the subtotal"; },
    unavailable_reads: function (n) { return held(n, "could not be read; it shows no value and is", "could not be read; they show no value and are") + " never counted as zero"; },
    opaque_value: function () { return "Part of the value cannot be looked through; it counts in the subtotal, but a scenario does not reach it"; },
    max_depth_hit: function () { return "The look-through stopped at its depth limit"; },
    cycles: function () { return "A wrapping cycle was found and cut"; },
    duplicates_removed: function (n) { return held(n, "was", "were") + " reported by two sources and counted once"; },
    scenario_range_not_available: function () { return "A scenario result has no range"; },
    relationship_after_as_of: function (n) { return plural(n, "relationship was", "relationships were") + " recorded only after the as-of time and " + (n === 1 ? "is" : "are") + " not followed"; },
    positions_changed_since_run: function () { return "The positions changed after this analysis was run; its figures are from before that change"; },
    base_currency_not_converted: function (n, x) {
      return x.reason === "nothing_was_read" ? "Nothing was read, so there is nothing to show in " + x.requested
        : "Amounts stay in " + x.amounts_in + ": there is no usable exchange rate to " + x.requested;
    }
  };
  // Why a scenario left a holding out, said after its status.
  var LEFT_OUT = {
    no_value: "no value to shock",
    status_not_valued: "its value cannot be used in a scenario",
    lending_fields_do_not_reconcile: "its collateral and debt do not add up to its value"
  };
  // How one asset stands for another: worker/lib/lookthrough.js RELATIONS.
  var RELATION = { wraps: "Wrapped", receipt_for: "Receipt token", bridged_from: "Bridged", lp_of: "Pool share" };
  // An input the analysis cannot run without.
  var INPUT = { price_snapshot: "a price snapshot", registry: "the asset registry" };
  // What one row of a concentration table is, for the index's explanation.
  var ROW = { underlying: ["asset", "assets"], issuer: ["issuer", "issuers"], chain: ["chain", "chains"], custodian: ["custodian", "custodians"], "class": ["asset class", "asset classes"] };

  // A code without words here is for the console, never for the reader.
  var unnamed = {};
  function noWords(code) {
    if (code && !unnamed[code] && root.console) { unnamed[code] = true; root.console.warn("[portfolio-analysis] no words for:", code); }
    return null;
  }
  function words(map, code) { return Object.prototype.hasOwnProperty.call(map, code) ? map[code] : noWords(code); }
  // The engine writes a reason as a sentence, some with a code in front
  // ("zero_valued_exposure: nothing valued is left after the loss").
  function reasonText(r) {
    var m = /^([a-z0-9]+(?:_[a-z0-9]+)+)(?::\s*(.+))?$/.exec(r || "");
    return !m ? r || "no reason given" : m[2] || noWords(m[1]) || "no explanation is available";
  }
  // Where an assumption's value comes from. A source that is a sentence, or
  // the name of a depth source, is shown as the engine gives it.
  function sourceText(s) {
    var m = /^template default(?: \((.+)\))?$/.exec(s || "");
    return !s ? "Not stated" : /^template:provisional/.test(s) ? "Provisional default" : s === "request" ? "Chosen for this run"
      : m ? "Default" + (m[1] ? ": " + m[1] : "") : s === "template" ? "Part of this scenario" : s;
  }

  function assumedText(x, L) {
    if (x.key === "asset_id") return name(L, x.value);
    if (/^(enum|flag|assumption)$/.test(x.unit || "")) return words(ASSUMED, String(x.value)) || String(x.value);
    return x.value + (x.unit && x.key !== "feed_id" ? " (" + x.unit + ")" : "");
  }
  // A metric about one position carries its id: "health_factor:pos_1".
  function metricText(a, metric) {
    var m = /^([^:]+)(?::(.+))?$/.exec(metric || "") || [];
    return (words(METRIC, m[1]) || String(m[1]).replace(/_/g, " ")) + (m[2] ? ": " + positionName(a, m[2]) : "");
  }

  /* ---------- labels and routes ---------- */
  function labelsOf(a) {
    var L = {};
    var c = (a && a.concentration) || {};
    Object.keys(c).forEach(function (k) {
      ((c[k] && c[k].rows) || []).forEach(function (r) { if (r.label && r.label !== r.key) L[r.key] = r.label; });
    });
    return L;
  }
  function name(L, id) { return id == null ? "unrecognised" : (L[id] || id); }
  function shortRef(ref) {
    var m = /^([a-z0-9_-]+):(0x[0-9a-f]{40})$/i.exec(ref || "");
    return m ? m[1] + ":" + m[2].slice(0, 6) + "…" + m[2].slice(-4) : (ref || "");
  }
  function positionName(a, pid) {
    var p = (a.provenance || {})[pid] || {};
    var ref = shortRef(p.raw_ref) || pid;
    return ref + (p.row != null ? " (row " + p.row + ")" : "");
  }
  function routeText(leg, L) {
    var steps = (leg.lineage || []).map(function (e) {
      var via = e.relation === "bridged_from" && leg.bridges && leg.bridges.length ? " via " + leg.bridges.map(function (b) { return name(L, b); }).join(", ") : "";
      return (words(RELATION, e.relation) || "Held through") + via + ": " + name(L, e.from) + " → " + name(L, e.to);
    });
    // What cannot be looked through stays with the last asset that was reached.
    if (leg.status === "opaque") steps.push("Stops at " + name(L, (leg.path || []).slice(-2)[0]));
    return leg.direct || !steps.length ? "Held directly" : steps.join("; ");
  }
  // An underlying with a canonical id opens its asset page at the portfolio's
  // date, so a concentration figure leads to its evidence (#536).
  function assetLink(a, id, text) {
    if (!/^ast_[0-9a-z]{26}$/.test(id || "")) return esc(text);
    var d = String((a.inputs || {}).as_of || "").slice(0, 10);
    return '<a href="/research/asset/?id=' + id + (/^\d{4}-\d{2}-\d{2}$/.test(d) ? "&amp;as_of=" + d : "") + '" data-asset-link>' + esc(text) + "</a>";
  }
  function pathText(path, L) { return (path || []).map(function (x) { return x === "opaque" ? "cannot look through" : name(L, x); }).join(" → "); }

  /* ---------- render ---------- */
  // Through the shared table (#535): complete lists in the analysis's own order, not sortable.
  // Its cells carry their column name, which research-account.css prints when rows stack into cards;
  // WIDE marks a column whose text needs a whole line there.
  var WIDE = { "data-wide": "" };
  function table(label, spec) {
    return root.DefiTable.html(Object.assign({ className: "pf-table", plain: true, complete: true, region: { className: "pf-scroll", label: label } }, spec));
  }
  function num(key, label, cell) { return { key: key, label: label, className: "pf-num", cell: cell }; }

  function summary(a) {
    var t = a.totals || {}, ccy = (a.inputs || {}).base_currency;
    var ex = [];
    if (t.unpriced_count) ex.push(plural(t.unpriced_count, "unpriced position", "unpriced positions"));
    if (t.unknown_count) ex.push(plural(t.unknown_count, "unrecognised contract", "unrecognised contracts"));
    if (t.unavailable_count) ex.push(plural(t.unavailable_count, "failed read", "failed reads"));
    var h = '<section class="pf-summary" aria-labelledby="pf-sum-h" data-section="summary"><h2 id="pf-sum-h">Priced subtotal</h2>';
    // Analysis contract 1.1.0 (#229): no read succeeded, so there is no subtotal. Never show $0.
    h += t.valued == null
      ? '<p class="pf-subtotal"><span class="pf-big" data-subtotal="none">No subtotal</span> ' +
        '<span class="pf-note" data-valued-status="' + esc(t.valued_status || "unavailable") + '">' + esc(t.valued_reason || "nothing was read") + "</span></p>"
      : '<p class="pf-subtotal"><span class="pf-big" data-subtotal="' + esc(t.valued) + '">' + esc(money(t.valued, ccy)) + "</span> " +
        '<span class="pf-note">priced subtotal, not a portfolio total</span></p>';
    h += '<p data-excludes>' + (ex.length ? "Leaves out " + esc(ex.join(", ")) + "." : "Every position is priced.") +
      " Value we cannot look through: " + esc(money(t.opaque, ccy)) + "." +
      (t.duplicate_count ? " " + esc(plural(t.duplicate_count, "duplicate", "duplicates")) + " counted once." : "") + "</p>";
    var i = a.inputs || {}, ps = i.price_snapshot || {};
    h += '<dl class="pf-facts">' +
      "<div><dt>As of</dt><dd>" + esc(day(i.as_of)) + "</dd></div>" +
      "<div><dt>Prices</dt><dd>snapshot " + esc(ps.id) + ", " + esc(day(ps.as_of)) + "</dd></div>" +
      "<div><dt>Asset registry</dt><dd>" + esc(i.registry_version) + "</dd></div>" +
      "<div><dt>Positions</dt><dd>" + esc(i.position_count) + "</dd></div>" +
      "<div><dt>Analysis</dt><dd><code>" + esc(a.analysis_id) + "</code></dd></div></dl>";
    return h + "</section>";
  }

  function uncertainty(a) {
    var u = a.uncertainty || [];
    if (!u.length) return "";
    var h = '<section aria-labelledby="pf-unc-h" data-section="uncertainty"><h2 id="pf-unc-h">What this leaves out</h2><ul class="pf-unc">';
    u.forEach(function (x) {
      var n = x.count != null ? x.count : (x.position_ids || []).length;
      var who = (x.position_ids || []).map(function (p) { return positionName(a, p); }).join(", ");
      var sentence = words(UNCERTAINTY, x.code);
      h += '<li data-code="' + esc(x.code) + '">' + esc(sentence ? sentence(n, x) : "These figures have one more limit that this page cannot describe") + (who ? ": " + esc(who) : "") +
        (!sentence && x.effect ? ' <span class="pf-note">(' + esc(x.effect) + ")</span>" : "") + "</li>";
    });
    return h + "</ul></section>";
  }

  function positions(a, L) {
    var legs = (a.lookthrough && a.lookthrough.legs) || [], ccy = (a.inputs || {}).base_currency;
    var h = '<section aria-labelledby="pf-pos-h" data-section="positions"><h2 id="pf-pos-h">Positions</h2>' +
      "<p>Each holding is traced to the asset underneath. A wrapped or bridged holding is counted once, under that asset.</p>";
    var t = table("Positions table", { id: "pf-positions", caption: { text: "Positions, looked through to their underlying asset" }, rows: legs, empty: "No positions.",
      rowAttrs: function (l) { return { "data-position": l.position_id, "data-leg-status": l.status }; },
      columns: [
        { key: "position", label: "Position", rowHeader: true, cell: function (l) { return esc(positionName(a, l.position_id)) + '<span class="pf-src">' + esc(l.source_id) + "</span>"; } },
        { key: "chain", label: "Chain", cell: function (l) { return esc(l.chain); } },
        { key: "underlying", label: "Underlying", cell: function (l) { return l.status === "opaque" ? "not known" : assetLink(a, l.underlying_id, name(L, l.underlying_id)); } },
        { key: "route", label: "Route", attrs: WIDE, cell: function (l) { return esc(routeText(l, L)) + (l.direct || l.status === "opaque" ? "" : '<span class="pf-once" data-counted-once>Counted once, as ' + esc(name(L, l.underlying_id)) + "</span>"); } },
        num("value", "Value", function (l) { return l.value == null ? '<span class="pf-none">no value</span>' : esc(money(l.value, ccy)); }),
        { key: "status", label: "Status", cell: function (l) {
          var s = statusView(l.status);
          return '<span class="pf-st" data-status="' + esc(s.tone) + '"' + (s.error ? ' data-status-error="' + esc(l.status) + '"' : "") + ">" + esc(s.text) + "</span>";
        } },
      ] });
    var notes = lookthroughNotes(a, L);
    ((a.lookthrough && a.lookthrough.duplicates) || []).forEach(function (d) {
      notes += "<li>" + esc(positionName(a, d.position_id)) + " from " + esc(d.source_id) + " duplicates " + esc(positionName(a, d.duplicate_of)) + "; counted once.</li>";
    });
    return h + t + (notes ? '<ul class="pf-unc" data-lookthrough-notes>' + notes + "</ul>" : "") + "</section>";
  }

  // The #230 look-through states, each as one plain sentence with a data-note hook.
  function lookthroughNotes(a, L) {
    var lt = a.lookthrough || {}, g = lt.guards || {}, edges = lt.edges || [], legs = lt.legs || [];
    var n = "";
    var li = function (key, text) { n += '<li data-note="' + key + '">' + esc(text) + "</li>"; };
    if (legs.length && !edges.length && legs.every(function (l) { return l.direct; }) && !Number((a.totals || {}).opaque || 0)) {
      li("all-direct", "Every holding is held directly; nothing needed looking through.");
    }
    var unavail = edges.filter(function (e) { return e.status !== "observed" && e.status !== "stale"; });
    if (unavail.length) li("relationships-unavailable", "Partial: " + plural(unavail.length, "relationship is", "relationships are") + " unavailable (" +
      unavail.map(function (e) { return name(L, e.from) + " → " + name(L, e.to); }).join("; ") + "); that value is shown as cannot look through.");
    var stale = edges.filter(function (e) { return e.status === "stale"; });
    if (stale.length) li("stale-relationships", plural(stale.length, "relationship is", "relationships are") + " stale (" +
      stale.map(function (e) { return name(L, e.from) + " → " + name(L, e.to) + ", recorded " + day(e.as_of); }).join("; ") + "); not followed, so that value is shown as cannot look through.");
    if (g.max_depth_hit) li("depth", "The look-through stopped at its depth limit (" + (a.inputs || {}).max_depth + "); the value below it is shown as cannot look through.");
    (g.cycles || []).forEach(function (c) {
      li("cycle", "Wrapping cycle found and cut: " + c.map(function (x) { return name(L, x); }).join(" → ") + ". Its value is shown as cannot look through.");
    });
    var unknownBridge = legs.filter(function (l) {
      return (l.lineage || []).filter(function (e) { return e.relation === "bridged_from"; }).length > (l.bridges || []).length;
    });
    if (unknownBridge.length) li("bridge-unknown", "Bridge unknown for " + plural(unknownBridge.length, "bridged holding", "bridged holdings") +
      ": " + unknownBridge.map(function (l) { return positionName(a, l.position_id); }).join(", ") + ". The bridge table does not show them as not bridged.");
    var iss = (a.concentration || {}).issuer;
    if (iss && (iss.rows || []).some(function (r) { return r.key === "unknown"; })) li("issuer-unknown", "Issuer unknown for part of the priced value; it has its own row and is left out of the concentration index.");
    return n;
  }

  // The index in sentences a reader can use; its figures are the payload's.
  function indexLine(k, ix) {
    if (!ix) return '<p class="pf-index" data-index="none">No concentration index is given for this table.</p>';
    var u = ROW[k] || ["row", "rows"];
    return '<p class="pf-index" data-index="' + esc(ix.value) + '">Concentration index (' + esc(ix.name) + "): " + esc(round(ix.value, 3)) +
      (ix.name === "HHI" ? ", where 1 means everything is in one " + u[0] + " and near 0 means it is spread evenly over many " + u[1] : ". " + esc(ix.formula)) +
      ". Value we cannot look through" + (k === "underlying" ? "" : ", or whose " + u[0] + " is not known,") + " is left out: " + esc(pct(ix.excluded_share)) + " of the priced subtotal.</p>";
  }

  function concentration(a, L) {
    var c = a.concentration || {}, ccy = (a.inputs || {}).base_currency;
    var keys = Object.keys(c);
    if (!keys.length) return "";
    var h = '<section aria-labelledby="pf-conc-h" data-section="concentration"><h2 id="pf-conc-h">Concentration</h2>' +
      "<p>Shares are of the priced subtotal. Each table says what its denominator leaves out.</p>";
    keys.forEach(function (k) {
      var d = c[k], id = "pf-c-" + esc(k), den = d.denominator || {};
      h += '<div class="pf-dim" data-dimension="' + esc(k) + '"><h3 id="' + id + '">' + esc(DIMENSION[k] || "By " + k) + "</h3>";
      // Value that cannot be looked through is a row of its own in the answer when there is any: it is shown once, last.
      var isCut = function (r) { return r.key === "opaque"; }, cut = (d.rows || []).filter(isCut)[0];
      var label = function (r) { return isCut(r) ? "Cannot look through" : r.key === "not_bridged" ? "Not bridged" : r.key === "unknown" ? (UNKNOWN_ROW[k] || "Unknown") : (r.label || r.key); };
      h += table(DIMENSION[k] || k, { id: "pf-t-" + k, labelledBy: id,
        rows: (d.rows || []).filter(function (r) { return !isCut(r); }).concat([Object.assign({}, cut, { key: "opaque", value: den.opaque })]),
        rowKey: function (r) { return r.key; },
        rowAttrs: function (r) { return Object.assign({ "data-value": r.value }, r.metric_id ? { "data-metric-id": r.metric_id } : null); },
        columns: [
          { key: "key", label: (DIMENSION[k] || k).replace(/^By /, "").replace(/^./, function (x) { return x.toUpperCase(); }), rowHeader: true, cell: function (r) {
            var lab = label(r);
            if (!r.paths && isCut(r)) return esc(lab);
            return (k === "underlying" ? assetLink(a, r.key, lab) : esc(lab)) + '<details class="pf-paths"><summary>Routes<span class="defi-sr-only"> for ' + esc(isCut(r) ? "value we cannot look through" : lab) + "</span></summary><ul>" +
              (r.paths || []).map(function (p) {
                var i = p.indexOf(":"), pid = p.slice(0, i), route = p.slice(i + 1).split(">");
                return "<li>" + esc(positionName(a, pid)) + ": " + esc(pathText(route, L)) + "</li>";
              }).join("") + "</ul></details>";
          } },
          num("value", "Value", function (r) { return esc(money(r.value, ccy)); }),
          num("share", "Share of priced", function (r) { return isCut(r) && r.share_of_valued == null ? "not in shares" : esc(pct(r.share_of_valued)); }),
          num("positions", "Positions", function (r) { return r.positions == null ? "–" : esc(r.positions); }),
        ],
        foot: [{ attrs: { "data-denominator": "" }, note: "Denominator: priced " + esc(money(den.valued, ccy)) + ". Left out: " +
          esc([plural(den.unpriced || 0, "unpriced", "unpriced"), plural(den.unknown || 0, "unrecognised", "unrecognised"),
            plural(den.unavailable || 0, "failed read", "failed reads"), plural(den.duplicates || 0, "duplicate", "duplicates")].join(", ")) + "." }] });
      h += indexLine(k, d.index) + "</div>";
    });
    return h + "</section>";
  }

  function fmtUnit(v, unit, ccy) {
    if (v == null) return "no value";
    if (/^fraction/.test(unit || "")) return pct(v);
    if (unit === ccy || unit === "USD") return money(v, unit);
    if (unit === "count") return String(v);
    return (round(v, 4) || v) + (unit && unit !== "ratio" ? " " + unit : "");
  }
  function scenario(a, L) {
    var s = a.scenario, ccy = (a.inputs || {}).base_currency;
    if (!s) return '<section aria-labelledby="pf-scn-h" data-section="scenario"><h2 id="pf-scn-h">Scenario</h2><p data-scenario="none">No scenario was run for this analysis.</p></section>';
    var h = '<section aria-labelledby="pf-scn-h" data-section="scenario"><h2 id="pf-scn-h">Scenario: ' + esc(s.template && s.template.name) +
      '</h2>';
    h += '<p class="pf-disclaimer" data-disclaimer>' + esc(s.disclaimer) + "</p>";
    var st = { computed: "Computed for every affected position.", partial: "Partial: " + plural((s.excluded || []).length, "position was", "positions were") + " left out (listed below).", not_applicable: "Not applicable: nothing in this portfolio is affected." }[s.status];
    if (!st) noWords(s.status);
    h += '<p data-scenario-status="' + esc(s.status) + '">' + esc(st || "The state of this scenario is not recognised.") +
      " Horizon: " + esc(s.horizon ? s.horizon.value + " " + s.horizon.unit : "not stated") + '. As of <span class="num">' + esc(day(s.as_of)) + "</span>.</p>";
    h += table("Assumptions", { id: "pf-assumptions", caption: { text: "Assumptions" }, rows: s.assumptions || [], empty: "No assumptions stated.",
      rowAttrs: function (x) { return { "data-assumption": x.key }; },
      columns: [
        { key: "key", label: "Assumption", rowHeader: true, cell: function (x) { return esc(words(ASSUMPTION, x.key) || x.key.replace(/_/g, " ")); } },
        { key: "value", label: "Value", cell: function (x) { return esc(assumedText(x, L)); } },
        { key: "range", label: "Range", cell: function (x) { return esc(x.low != null ? x.low + " to " + x.high : "fixed"); } },
        { key: "source", label: "Source", attrs: function (x) { return Object.assign({}, WIDE, /provisional/.test(x.source || "") ? { "data-provisional": "" } : null); }, cell: function (x) { return esc(sourceText(x.source)); } },
      ] });
    h += table("Scenario results", { id: "pf-results", caption: { text: "Results" }, rows: s.results || [], empty: "No results.",
      rowAttrs: function (r) { return { "data-metric": r.metric }; },
      columns: [
        { key: "metric", label: "Result", rowHeader: true, cell: function (r) { return esc(metricText(a, r.metric)); } },
        num("value", "Value", function (r) { return esc(r.status === "not_defined" ? "not defined" : fmtUnit(r.value, r.unit, ccy)); }),
        { key: "range", label: "Range and basis", attrs: WIDE, cell: function (r) {
          // A share over a zero total has no value (scenarios contract 2.0.0, #567):
          // say so, never show 0%. One undefined bound is named in place of a number.
          var bound = function (v) { return v == null ? "not defined" : fmtUnit(v, r.unit, ccy); };
          if (r.status === "range_not_available") return '<span data-range="none">Range not available: ' + esc(reasonText(r.reason)) + "</span>";
          if (r.status === "not_defined") return '<span data-range="none">Not defined: ' + esc(reasonText(r.reason)) + "</span>";
          return '<span data-range="' + esc(r.low == null ? "none" : r.low) + ".." + esc(r.high == null ? "none" : r.high) + '">' + esc(bound(r.low)) + " to " + esc(bound(r.high)) + '</span><span class="pf-basis">' + esc(String(r.range_basis || "").replace(/^[a-z_]+/, function (key) { return key.replace(/_/g, " "); })) + "</span>" +
            ((r.undefined_bounds || []).length ? '<span data-undefined-bounds="' + esc(r.undefined_bounds.join(" ")) + '"> (' + esc(r.reason ? reasonText(r.reason) : "a bound is not defined") + ")</span>" : "");
        } },
      ] });
    if ((s.excluded || []).length) {
      h += '<h3>Left out of the scenario</h3><ul class="pf-unc" data-scenario-excluded>' + s.excluded.map(function (x) {
        var why = words(LEFT_OUT, x.reason);
        return "<li>" + esc(positionName(a, x.position_id)) + ": " + esc(statusView(x.status).text) + (why ? " (" + esc(why) + ")" : "") + "</li>";
      }).join("") + "</ul>";
    }
    if ((s.not_modelled || []).length) {
      h += '<h3>Not modelled</h3><ul class="pf-unc" data-not-modelled>' + s.not_modelled.map(function (x) { return "<li>" + esc(x) + "</li>"; }).join("") + "</ul>";
    }
    return h + "</section>";
  }

  // #230 "historical as-of": a requested past as-of is said first, in words.
  function historical(a, requested) {
    if (!requested) return "";
    var at = (a.inputs || {}).as_of;
    return '<p class="pf-historical" data-historical="' + esc(at) + '">Historical view: figures as of ' + esc(day(at)) +
      ", with the prices and relationships recorded then. They are not today's figures.</p>";
  }

  function render(a) {
    if (!a || a.kind !== "portfolio_analysis") return null;
    var L = labelsOf(a);
    return summary(a) + uncertainty(a) + positions(a, L) + concentration(a, L) + scenario(a, L);
  }
  function isEmpty(a) { return !!a && a.inputs && Number(a.inputs.position_count) === 0; }

  // 422 insufficient_inputs: name what is missing, print no figure.
  function missingText(m, L, a) {
    if (m.input) return words(INPUT, m.input) || "an input this page cannot name";
    var ev = String(m.evidence || "");
    var who = m.asset_id ? name(L, m.asset_id) : m.position_id ? "position " + (a ? positionName(a, m.position_id) : m.position_id) : "";
    if (ev === "depth") return "exit depth for " + who;
    var st = ev === "value" && m.status && words(STATUS, m.status);
    if (ev === "value") return "a value for " + who + (st ? " (" + st[1].split(";")[0].toLowerCase() + ")" : "");
    if (/^lending\./.test(ev)) return "lending " + ev.slice(8).replace(/_/g, " ") + " for " + who;
    return ev.replace(/[._]/g, " ") + (who ? " for " + who : "");
  }

  root.DefiPortfolio = { round: round, money: money, pct: pct, statusView: statusView, routeText: routeText,
    render: render, historical: historical, lookthroughNotes: lookthroughNotes, isEmpty: isEmpty, missingText: missingText, labelsOf: labelsOf, STATUS: STATUS };

  /* ---------------- page ---------------- */
  var doc = root.document;
  var view = doc && doc.getElementById("portfolio-analysis");
  var S = root.DefiStatus, A = root.DefiAccess, TR = root.DefiThresholdRule;
  if (!view || !S || !A) return;
  var body = doc.getElementById("pf-body"), rulesEl = doc.getElementById("pf-rules");
  var q = new URLSearchParams(root.location.search);
  var id = /^prt_[A-Za-z0-9_-]{1,64}$/.test(q.get("id") || "") ? q.get("id") : "";
  function say(m) { S.announce(view, m); }
  var imp = doc.getElementById("pf-import");
  if (imp && id) imp.querySelector("a").href = "/research/portfolio/import/?id=" + encodeURIComponent(id);
  // Offered once the service has answered for this portfolio: an import without
  // an account, or into a portfolio that is not there, can only fail.
  function offerImport() { if (imp) imp.hidden = false; }
  var assistant = doc.getElementById("pf-assistant"); // only in a build with research_assistant on (#806)
  if (assistant && id) { assistant.querySelector("a").href = "/dashboard/research-assistant/?portfolio=" + encodeURIComponent(id); assistant.hidden = false; }
  function base() { return (root.DEFI_API_BASE || "").replace(/\/$/, ""); }

  async function get(path) {
    try {
      var res = await root.fetch(base() + path, { credentials: "include" });
      var j = null;
      try { j = await res.json(); } catch (e) { j = null; }
      if (!j && res.ok && res.status !== 204) throw new Error("unreadable answer");
      return { ok: res.ok, status: res.status, body: j || {} };
    } catch (e) { return { ok: false, status: 0, body: { error: "network" } }; }
  }

  async function rules() {
    if (!rulesEl) return;
    var page = "/research/alerts/rule/?subject_type=portfolio&amp;subject_id=" + encodeURIComponent(id);
    var create = '<a class="pf-act" href="' + page + '">Create a threshold alert for this portfolio</a>';
    if (!TR) { rulesEl.innerHTML = ""; return; }
    var r = await TR.api("GET", "/rules");
    if (!Array.isArray(r.body.rules)) r.ok = false;
    var h = '<h2 id="pf-rules-h">Threshold alerts on this portfolio</h2>';
    if (!r.ok) {
      rulesEl.innerHTML = h + '<p data-rules="unavailable">Alert rules could not be loaded. The analysis above is not affected.</p><p>' + create + "</p>";
      return;
    }
    var mine = (r.body.rules || []).filter(function (x) { return x.subject_type === "portfolio" && x.subject_id === id; });
    if (!mine.length) { rulesEl.innerHTML = h + '<p data-rules="none">No threshold alerts on this portfolio yet.</p><p>' + create + "</p>"; return; }
    rulesEl.innerHTML = h + '<ul class="pf-rules">' + mine.map(function (x) {
      return '<li data-rule-id="' + esc(x.id) + '"><span>' + esc(x.metric_label || x.metric) + " " + esc(x.comparator) + " " + esc(TR.fmt(x.trigger, x)) + "</span> " + TR.chipHtml(x) + "</li>";
    }).join("") + "</ul><p>" + create + ' <a href="' + page + '#tr-list-h">All your threshold alerts</a></p>';
  }

  // The portfolio's stored runs, newest first (#233). Read when opened. Dates
  // only: the figures of a run are shown by opening it.
  var runsEl = doc.getElementById("pf-runs"), runsBody = doc.getElementById("pf-runs-body");
  function runLink(r) {
    var p = new URLSearchParams(q);
    ["view", "as_of"].forEach(function (k) { p.delete(k); });
    p.set("run", r.lookthrough_id);
    return "/research/portfolio/?" + p.toString();
  }
  function runRow(r) {
    var when = "As of " + day(r.as_of), here = q.get("run") === r.lookthrough_id && r.opened_by_id;
    var note = "stored " + day(r.stored_at) + (r.opened_by_id ? "" : ". Same figures as a run stored earlier, so only that one opens.");
    return '<li data-run-id="' + esc(r.run_id) + '">' + (r.opened_by_id
      ? '<a href="' + esc(runLink(r)) + '"' + (here ? ' aria-current="true"' : "") + ">" + esc(when) + "</a>" + (here ? " (shown above)" : "")
      : "<span>" + esc(when) + "</span>") + ' <span class="pf-note">' + esc(note) + "</span></li>";
  }
  async function runs(after) {
    var btn = runsBody.querySelector("[data-runs-more]");
    if (btn) btn.disabled = true;
    else runsBody.innerHTML = '<p data-runs="loading">Loading stored runs…</p>';
    var r = await get("/api/v1/portfolios/" + encodeURIComponent(id) + "/lookthrough/runs?limit=20" + (after ? "&after=" + encodeURIComponent(after) : ""));
    var list = r.body.data && r.body.data.runs;
    if (!r.ok || !Array.isArray(list)) {
      var why = r.status === 401 ? "Sign in to see the stored runs." : "The stored runs could not be loaded. This does not mean there are none.";
      // Rows already on screen stay; the button is offered again.
      if (btn) { btn.disabled = false; btn.previousElementSibling.textContent = why; }
      else runsBody.innerHTML = '<p data-runs="unavailable">' + why + '</p><p><button type="button" class="pf-act" data-runs-more>Try again</button></p>';
      say(why);
      return;
    }
    var next = (r.body.links || {}).next, last = list.length ? list[list.length - 1].run_id : null;
    if (!after && !list.length) {
      runsBody.innerHTML = '<p data-runs="none">No run is stored for this portfolio yet.</p>';
      say("No stored runs.");
      return;
    }
    var ul = after ? runsBody.querySelector("ul") : null;
    if (!ul) {
      runsBody.innerHTML = '<p>Each run keeps its figures as they were on its date. Newest date first.</p><ul class="pf-unc"></ul>';
      ul = runsBody.querySelector("ul");
    }
    var had = ul.children.length;
    ul.insertAdjacentHTML("beforeend", list.map(runRow).join(""));
    var more = runsBody.querySelector("[data-runs-foot]");
    if (more) more.remove();
    if (next && last) runsBody.insertAdjacentHTML("beforeend", '<div data-runs-foot><p data-runs-note></p><button type="button" class="pf-act" data-runs-more data-after="' + esc(last) + '">Show older runs</button></div>');
    // The button that had focus is gone or moved: continue at the first new row.
    if (had && ul.children[had]) { ul.children[had].tabIndex = -1; ul.children[had].focus(); }
    say(plural(ul.children.length, "stored run", "stored runs") + " listed" + (next ? ", more available." : "."));
  }
  function offerRuns() {
    if (!runsEl || !runsBody) return;
    runsEl.hidden = false;
    runsEl.addEventListener("toggle", function () { if (runsEl.open && !runsBody.firstChild) runs(); });
    runsBody.addEventListener("click", function (e) {
      var b = e.target.closest("[data-runs-more]");
      if (b && b.dataset.after) runs(b.dataset.after);
      else if (b) { runsBody.innerHTML = ""; runs(); }
    });
  }

  // A saved view pinned to one stored run (#233). Only that run is read: when
  // it cannot be, the page says so and offers current data as a link.
  async function pinnedRun() {
    var current = new URLSearchParams(q), run = q.get("run");
    ["run", "view", "as_of"].forEach(function (k) { current.delete(k); });
    var href = "/research/portfolio/?" + current.toString();
    S.render(body, "loading", { title: "Portfolio analysis", view: view });
    var r = /^lkt_[0-9a-f]{32}$/.test(run) ? await get("/api/v1/portfolios/" + encodeURIComponent(id) + "/concentration?by=underlying&run=" + run) : { ok: false, status: 400, body: {} };
    body.removeAttribute("aria-busy");
    if (r.status === 401) {
      body.innerHTML = A.html(r, { feature: "Portfolio analysis" });
      say("Sign in to see your portfolio.");
      return;
    }
    offerRuns();
    var d = r.body.data || {};
    if (!r.ok || !d.run || d.lookthrough_id !== run || !Array.isArray(d.rows)) {
      var gone = r.status === 404 && d.error && d.error.field === "run";
      body.innerHTML = S.block("unavailable", {
        title: "Pinned portfolio run unavailable",
        detail: gone ? "This run is no longer stored for this portfolio. No other run is shown in its place." : "The saved run could not be loaded. No other run is shown in its place.",
        action: { label: "Open current portfolio analysis", href: href }
      });
      say("Pinned portfolio run unavailable.");
      return;
    }
    var a = { concentration: { underlying: d }, inputs: { as_of: d.run.as_of, base_currency: d.run.currency }, provenance: {} };
    body.innerHTML = '<div class="pf-historical" data-pinned-run="' + esc(run) + '"><strong>Pinned view.</strong> This is one stored run, dated ' + esc(day(d.run.as_of)) +
      ". Its figures do not change, and they are not today's. " + '<a href="' + esc(href) + '">See current data</a></div>' +
      (q.get("scenario") ? '<p data-scenario-not-run>The scenario saved with this view is not run on a pinned run.</p>' : "") +
      concentration(a, labelsOf(a));
    view.dataset.run = run;
    view.dataset.asOf = String(d.run.as_of).slice(0, 10);
    offerImport();
    say("Pinned portfolio run of " + day(d.run.as_of) + " loaded.");
  }

  async function load() {
    var list = view.dataset.portfolios; // set by the page only when the list of portfolios exists
    var on = list ? { label: "Your portfolios", href: list } : { label: "Back to the asset index", href: "/research/" };
    if (!id) {
      body.removeAttribute("aria-busy");
      body.innerHTML = list ? S.block("empty", { title: "Portfolio analysis", detail: "No portfolio chosen. This page shows one portfolio at a time.", action: on })
        : S.block("unavailable", { title: "Portfolio analysis", detail: "Portfolios are not available yet, so there is no exposure to show.", action: on });
      say(list ? "No portfolio chosen." : "Portfolios are not available yet.");
      return;
    }
    if (q.has("run")) return pinnedRun();
    S.render(body, "loading", { title: "Portfolio analysis", view: view });
    var pass = new URLSearchParams();
    ["scenario", "asset_id", "discount", "as_of", "depth"].forEach(function (k) { if (q.get(k)) pass.set(k, q.get(k)); });
    var r = await get("/api/v1/portfolios/" + encodeURIComponent(id) + "/analysis" + (pass.toString() ? "?" + pass : ""));
    body.removeAttribute("aria-busy");
    if (r.status === 401 || r.status === 402 || r.status === 403) {
      body.innerHTML = A.html(r, { feature: "Portfolio analysis" }) + '<p>The public asset pages stay open without an account. <a href="/research/">Asset index</a></p>';
      say({ sign_in_required: "Sign in to see your portfolio.", tier_required: "Portfolio analysis is not available on your plan." }[A.reason(r)] || "Portfolio analysis is not available right now.");
      return;
    }
    if (r.status === 404 && r.body.error === "not_found") {
      body.innerHTML = S.block("empty", { title: "Portfolio not found", detail: "There is no portfolio with this link on your account. It may have been deleted.", action: on });
      say("Portfolio not found.");
      return;
    }
    offerRuns();
    if (r.status === 422 && r.body.error === "insufficient_inputs") {
      var miss = r.body.missing || [];
      offerImport();
      body.innerHTML = '<div data-state-root>' + S.block("unavailable", { title: "Portfolio analysis", detail: "There is not enough data for this analysis. No figures are shown, because a partial figure would be misleading." }) +
        '<h2 id="pf-miss-h">Missing</h2><ul class="pf-unc" data-missing aria-labelledby="pf-miss-h">' + miss.map(function (m) { return "<li>" + esc(missingText(m, {})) + "</li>"; }).join("") + "</ul></div>";
      say("Not enough data: " + miss.length + " input" + (miss.length === 1 ? "" : "s") + " missing.");
      return;
    }
    if (!r.ok || r.body.kind !== "portfolio_analysis") {
      body.innerHTML = S.block("unavailable", { title: "Portfolio analysis", detail: r.status === 404 ? "This analysis is not available yet." : r.ok ? "The portfolio service answered without an analysis." : "The portfolio service did not answer.",
        rely: "Nothing was changed on your portfolio.", action: r.status === 404 ? on : { label: "Try again", href: root.location.href } });
      say("Portfolio analysis unavailable.");
      return;
    }
    var a = r.body;
    offerImport();
    if (isEmpty(a)) {
      body.innerHTML = S.block("empty", { title: "Portfolio analysis", detail: "This portfolio has no positions yet. Import a file or add an address to see exposure; no sample figures are shown." });
      say("This portfolio has no positions.");
      return;
    }
    body.innerHTML = historical(a, q.get("as_of")) + render(a);
    var bad = body.querySelectorAll("[data-status-error]").length;
    var t = a.totals || {};
    say("Portfolio analysis loaded. " + (t.valued == null ? "No subtotal: " + (t.valued_reason || "nothing was read") : "Priced subtotal " + money(t.valued, (a.inputs || {}).base_currency)) + "; " +
      ((t.unpriced_count || 0) + (t.unknown_count || 0) + (t.unavailable_count || 0)) + " positions left out." + (bad ? " " + bad + " position status could not be shown." : ""));
    rules();
  }
  load();
  if (id && root.DefiViewsMenu) root.DefiViewsMenu.mount(view, { kind: "portfolio", slot: doc.getElementById("vw-slot") });
})(typeof window !== "undefined" ? window : globalThis);
