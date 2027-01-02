/* DeFi Scoring – research-asset.js
 *
 * Public asset detail at /research/asset/?id=ast_… (#218). Renders what
 * DefiResearchSource.asset() returns: the asset record, the snapshot in force
 * at ?as_of (or the latest), its dimensions, features and evidence, and the
 * append-only timeline.
 *
 * Rules this page keeps (tested in test/research-asset-a11y.cjs):
 *   - the rating comes first, and what its number means stays next to it;
 *     its subject type, date, model version and horizon are one line under it.
 *     Identifiers, the snapshot and a permalink to it open below that line;
 *   - every number shows its unit and its as-of;
 *   - a dimension whose input is unavailable or insufficient shows its status
 *     and no contribution; a withheld rating shows no overall number anywhere,
 *     including the document title;
 *   - the timeline is a dated list; a coverage gap is drawn as a gap entry,
 *     never smoothed over; rating changes say whether the model, the inputs or
 *     coverage moved.
 * It computes nothing: contributions, bands and attributions come from the
 * snapshot.
 */
(function () {
  "use strict";
  var S = window.DefiStatus, SRC = window.DefiResearchSource;
  var view = document.getElementById("research-asset");
  if (!view || !S || !SRC) return;
  var $ = function (id) { return document.getElementById(id); };

  var BAND_LABEL = { low: "Low risk", moderate: "Moderate risk", elevated: "Elevated risk", high: "High risk", severe: "Severe risk" };
  var BAND_MARK = { low: "○", moderate: "◔", elevated: "◑", high: "◕", severe: "●" };
  var AGGREGATION = { weighted_mean: "weighted mean", worst_of: "worst of" };
  var CONFIDENCE = { high: "High", medium: "Medium", low: "Low" };
  var SUBJECT = { asset: "Asset", nft_collection: "NFT collection" };
  var REASON = {
    subject_tombstoned: "Asset merged, migrated or removed",
    subject_excluded: "Outside what the class model covers",
    subject_model_mismatch: "The model does not cover this kind of asset",
    override_withholding: "Withheld by a reviewer while evidence is checked; dimensions are not shown while it is in force",
    class_model_not_ready: "No approved model for this class yet",
    below_onboarding_threshold: "Below the evidence threshold to be rated",
    required_dimension_insufficient: "A required dimension lacks evidence",
    sources_in_conflict: "Sources disagree beyond tolerance",
    input_stale: "A required input is out of date",
    missing_circulating_supply: "Circulating supply is not published",
  };
  var EV_TYPE = { market_feed: "Market feed", chain_read: "Chain read", node_rpc: "Chain read", attestation: "Attestation", issuer_filing: "Issuer filing", marketplace: "Marketplace", reviewer_note: "Reviewer note", indexer: "Indexer", curated_research: "Curated research" };
  var TL_TYPE = {
    rating_published: "Rating published", rating_withheld: "Rating withheld", band_changed: "Band change",
    model_version_changed: "Model version change", evidence_added: "New evidence", coverage_lost: "Coverage lost",
    coverage_restored: "Coverage restored", correction: "Correction", identifier_event: "Identifier event",
    override_applied: "Override applied", override_expired: "Override expired",
  };
  // Dimensions, inputs and evidence carry #119 data-status words. A reviewer
  // hold has no data word: it is `insufficient` with reason
  // `override_withholding`, shown as "Withheld by review". `observed` maps to
  // no state (the value is shown).
  function stateOf(x) {
    if (!x) return "insufficient";
    if (x.reason === "override_withholding") return "withheld";
    return S.fromStatus(x.status);
  }
  // ISO 8601 day/hour windows in words; anything else is shown as published.
  function span(w) {
    var m = /^P(?:(\d+)D)?(?:T(\d+)H)?$/.exec(w || "");
    if (!m || (!m[1] && !m[2])) return w || "not recorded";
    var u = function (n, s) { return +n + " " + s + (+n === 1 ? "" : "s"); };
    return [m[1] && u(m[1], "day"), m[2] && u(m[2], "hour")].filter(Boolean).join(" ");
  }
  function horizon(h) { return h === "point_in_time" ? "point in time" : span(h); }

  var label = SRC.label;

  function esc(s) {
    return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }
  function day(iso) { return iso ? String(iso).slice(0, 10) : ""; }
  function when(iso) { return iso ? '<time datetime="' + esc(iso) + '">' + esc(String(iso).slice(0, 16).replace("T", " ")) + " UTC</time>" : ""; }
  function groupDigits(dec) {
    var s = String(dec), sign = s[0] === "-" ? "-" : "", parts = s.slice(sign.length).split("."), int = parts[0], out = "";
    while (int.length > 3) { out = "," + int.slice(-3) + out; int = int.slice(0, -3); }
    return sign + int + out + (parts[1] ? "." + parts[1] : "");
  }
  function pct(frac) { var n = frac == null || frac === "" ? NaN : Number(frac); return isFinite(n) ? Math.round(n * 1000) / 10 + "%" : null; }
  // Rest of a tag showing an id. A 64-character observation id wraps to one
  // letter a line in a narrow cell; its full form is the title, the row id and
  // the download.
  function idText(id) { return id.length > 40 ? ' title="' + esc(id) + '">' + esc(id.slice(0, 8) + "…" + id.slice(-4)) : ">" + esc(id); }
  function qs() { return new URLSearchParams(location.search); }
  function selfHref(changes) {
    var p = qs();
    Object.keys(changes).forEach(function (k) { if (changes[k] == null) p.delete(k); else p.set(k, changes[k]); });
    if (!changes.snapshot) p.delete("snapshot"); // it belongs to this asset and this date
    p.delete("symbol"); p.delete("find"); // a search of the bar above the page stays where it was made
    return location.pathname + "?" + p.toString();
  }
  // Plain text, for callers that compose a sentence and escape it once.
  function fmtValueText(v, unit) {
    if (v == null) return null;
    if (unit === "USD") { var usd = groupDigits(v); return usd[0] === "-" ? "-$" + usd.slice(1) : "$" + usd; }
    return String(v) + (unit === "%" ? "%" : unit ? " " + unit : "");
  }
  // The same value as markup-safe HTML.
  function fmtValue(v, unit) {
    var t = fmtValueText(v, unit);
    return t == null ? null : esc(t);
  }

  // An evidence title that is a figure, with or without its name ("Depth:
  // 5200000 USD"), reads as the dimensions table writes it. Anything else, a
  // sentence or a value of another form, stays as published.
  function evTitle(t) {
    var m = /^([^:]*: )?(\d+(?:\.\d+)?) (USD|%)$/.exec(t || "");
    return esc(m ? (m[1] || "") + fmtValueText(m[2], m[3]) : t);
  }

  // ---- Facts ------------------------------------------------------------------
  function dl(cls, rows) {
    return '<dl class="' + cls + '">' + rows.map(function (r) { return "<div><dt>" + r[0] + "</dt><dd>" + r[1] + "</dd></div>"; }).join("") + "</dl>";
  }
  // Who the asset is to a machine: under "About this rating", or in the facts of
  // a page that has no rating to open.
  function identifiers(a) {
    var id = function (v) { return '<span class="rs-id">' + esc(v) + "</span>"; };
    return [["Subject", esc(label(SUBJECT, a.subject_type || "asset", "Not described here"))], ["Asset identifier", id(a.asset_id)]]
      .concat(a.issuer ? [["Issuer identifier", id(a.issuer.entity_id)]] : []);
  }
  function facts(a, snap) {
    var rows = [];
    var item = function (k, v) { rows.push([k, v]); };
    if (snap) {
      var other = snap.measure; // NFT collections (#172) and real-world assets (#171) are not ordered by capitalization
      item(other ? "Rank by " + esc(other.noun) : "Rank by capitalization", snap.rank == null
        ? S.badge("insufficient", { text: "Unranked" }) + '<span class="rs-reason">' + esc(REASON[snap.rank_reason] || snap.rank_reason || "") + "</span>"
        : "#" + esc(snap.rank) + (snap.rank_status === "tied" ? " (tied)" : "") + '<span class="rs-sub">in cohort, as of ' + when(snap.rank_as_of || snap.as_of) + "</span>");
      item(other ? esc(other.label) : "Circulating cap (USD)", (other ? '<span class="rs-sub" data-indicative>' + esc(other.note) + "</span>" : "") + (snap.cap_usd == null ? S.badge("unavailable", { text: "No value" })
        : "$" + esc(groupDigits(snap.cap_usd)) + '<span class="rs-sub">as of ' + when(snap.cap_as_of) + "</span>" + (snap.cap_status === "stale" ? S.badge("stale") : "") +
          (snap.cap_stale ? '<span class="rs-reason" data-stale-block>The supply was last read from the chain at ' + esc(String(snap.cap_stale.block_time).slice(0, 16).replace("T", " ")) + " UTC" + (snap.cap_stale.block ? ", block " + esc(snap.cap_stale.block) : "") + ".</span>" : "")));
    }
    item("Classes", esc(SRC.classes(a.classes) || "Not recorded"));
    if (a.deployments && a.deployments.length) {
      item("Deployments", a.deployments.map(function (d) { return esc(SRC.CHAIN[d.chain] || d.chain) + '<span class="rs-sub rs-id">' + esc(d.natural_key) + "</span>"; }).join(""));
    }
    if (a.issuer) item("Issuer", esc(a.issuer.name));
    (a.relationships || []).forEach(function (r) {
      item(r.type === "wraps" ? "Wraps" : r.type === "migrated_from" ? "Migrated from" : esc(r.type),
        '<a href="' + esc(selfHref({ id: r.asset_id })) + '">' + esc(r.name) + "</a>" + (r.via ? '<span class="rs-sub">via ' + esc(r.via) + "</span>" : ""));
    });
    return dl("rs-strip ra-facts", rows.concat(hasRecord(snap) ? [] : identifiers(a)));
  }

  // The one way a rating is cited (#220): subject, value or reason, band,
  // as-of, model and a link to the rating as published.
  function cite(assetId, g, name, snapAsOf, condition) {
    return window.DefiCitation ? window.DefiCitation.html({ subject_type: "asset", asset_id: assetId, snapshot_id: g.snapshot_id, value: g.value,
      band: g.band, status: g.status, withheld_reason: g.withheld_reason, as_of: g.as_of, model_version: g.model_version, horizon: g.horizon,
      snapshot_as_of: snapAsOf, critical_condition: condition }, { name: name }) : "";
  }
  // Recorded but without a rating that could be read: nothing to describe or cite.
  function hasRecord(snap) { return !!snap && snap.rating.status !== "not_published" && snap.rating.status !== "unreadable"; }
  function rating(snap, ans) {
    var g = snap.rating;
    if (!hasRecord(snap)) {
      // The answer lists the ratings that were published: the newest is one press away.
      var other = g.status === "not_published" && ans.latest_rating;
      return '<section class="ra-rating" aria-labelledby="ra-rating-h"><h2 id="ra-rating-h">Rating</h2>' +
        S.block(g.status === "unreadable" ? "unavailable" : "empty", { title: "Rating", detail: g.status === "unreadable" ? undefined : g.message,
          missing: g.status === "unreadable" ? g.message : undefined, rely: "The registry and capitalization figures on this page do not depend on it.",
          action: other ? { label: "Open the most recent rating, dated " + day(other.as_of), href: selfHref({ as_of: day(other.as_of), snapshot: other.snapshot_id }) } : null }) + "</section>";
    }
    var a = ans.asset, permalink = location.origin + "/research/asset/?id=" + encodeURIComponent(a.asset_id) + "&as_of=" + day(snap.as_of) + "&snapshot=" + encodeURIComponent(snap.snapshot_id);
    var days = /^(\d+) days?$/.exec(horizon(g.horizon)), sub = function (t) { return '<span class="rs-sub">' + t + "</span>"; };
    // Kept when the score is withheld: date and method still apply to this asset.
    var line = '<p class="ra-rating__line">' + [esc(label(SUBJECT, a.subject_type || "asset", "Subject")) + " rating", 'as of <time datetime="' + esc(g.as_of) + '">' + esc(day(g.as_of)) + "</time>",
      'model <span class="rs-id">' + esc(snap.model_version) + "</span>", esc(days ? days[1] + "-day horizon" : "horizon " + horizon(g.horizon))].join(" · ") + "</p>";
    var sure = dl("ra-rating__meta ra-rating__sure", [
      ["Confidence", (g.confidence ? esc(label(CONFIDENCE, g.confidence, "Not described here")) : "Not recorded") + sub("How sure the model is")],
      ["Inputs covered", esc(pct(g.coverage) || "Not recorded") + sub("Share of the model's inputs that were observed")]]);
    var about = '<details class="ra-about"><summary>About this rating</summary>' + dl("ra-rating__meta", identifiers(a).concat([
      ["Direction", "Higher severity means more risk"],
      ["Horizon", esc(horizon(g.horizon))],
      ["Model", '<span class="rs-id">' + esc(snap.model_version) + '</span> · <a href="/methodology/#model-versioning" data-methodology>Methodology</a>'],
      ["As of", when(g.as_of)],
      ["Snapshot", '<span class="rs-id">' + esc(snap.snapshot_id) + '</span> · <a href="' + esc(permalink) + '" data-permalink>Permalink</a>']])) + "</details>";
    var head;
    if (g.value == null) {
      var st = g.status === "partially_assessed" ? "partial" : g.withheld_reason === "override_withholding" ? "withheld" : "insufficient";
      head = '<p class="ra-rating__value">' + S.badge(st, { text: g.status === "partially_assessed" ? "Partially assessed: no overall rating" : "Not scored" }) + "</p>" +
        (g.withheld_reason ? '<p class="rs-reason">' + esc(label(REASON, g.withheld_reason, "The recorded reason has no description yet")) + "</p>" : "");
    } else {
      head = '<p class="ra-rating__value"><span class="rs-sev ra-big">' + esc(g.value) + '</span> <span class="rs-sub" style="display:inline">/100 risk severity</span>' +
        '<span class="rs-band rs-band--' + esc(g.band) + '" data-mark="' + (BAND_MARK[g.band] || "") + '">' + esc(label(BAND_LABEL, g.band, "Band not described here")) + "</span></p>" +
        '<p class="ra-rating__line">From 0 to 100: higher means more risk.</p>';
    }
    return '<section class="ra-rating" aria-labelledby="ra-rating-h"><h2 id="ra-rating-h">Rating</h2>' + head + line + sure + about +
      '<div class="ra-cite">Cite this rating: ' + cite(a.asset_id, g, a.name, snap.as_of, snap.critical_condition) + "</div></section>";
  }

  // ---- Drivers ------------------------------------------------------------------
  function drivers(snap) {
    var g = snap.rating, dims = snap.dimensions || [];
    var h = ['<section aria-labelledby="ra-drivers-h"><h2 id="ra-drivers-h">What drives this rating</h2>'];
    if (g.withheld_reason === "override_withholding" || (dims.length && dims.every(function (d) { return stateOf(d) === "withheld"; }))) {
      h.push(S.block("withheld", { title: "Dimensions", detail: "Dimensions are not shown while a reviewer withholds this rating.",
        rely: "Earlier published snapshots stay available from the snapshot selector and the timeline." }));
      return h.join("") + "</section>";
    }
    if (!dims.length) {
      h.push(S.block("empty", { title: "Dimensions", detail: g.withheld_reason ? "This snapshot carries no dimensions, for the reason given above." : "This snapshot carries no dimensions." }));
      return h.join("") + "</section>";
    }
    var contributing = dims.filter(function (d) { return d.contribution != null; });
    if (contributing.length) {
      // Contributions are published strings; comparing them picks the largest,
      // it does not compute one. Equal leaders are named together.
      var max = contributing.reduce(function (m, d) { return Math.max(m, Number(d.contribution)); }, -Infinity);
      var tops = contributing.filter(function (d) { return Number(d.contribution) === max; });
      var because = function (d) { return esc(d.features[0].label.toLowerCase()) + " of " + fmtValue(d.features[0].value, d.features[0].unit); };
      h.push('<p class="ra-lead" data-lead>' + (tops.length === 1
        ? "The largest driver is <strong>" + esc(tops[0].label) + "</strong>: " + esc(tops[0].contribution) + " of " + esc(g.value) + " severity points, from " + because(tops[0]) + "."
        : "The largest drivers, equal at " + esc(tops[0].contribution) + " of " + esc(g.value) + " severity points each, are " +
          tops.map(function (d) { return "<strong>" + esc(d.label) + "</strong> (" + because(d) + ")"; }).join(" and ") + ".") + "</p>");
    } else if (g.value != null && snap.aggregation === "worst_of") {
      // Named by matching the published severities; nothing is computed.
      var setBy = dims.filter(function (d) { return S.isUsable(stateOf(d)) && d.severity != null && Number(d.severity) === Number(g.value); });
      h.push('<p class="ra-lead" data-lead>The worst dimension sets this rating' + (setBy.length ? ": " + setBy.map(function (d) { return "<strong>" + esc(d.label) + "</strong>"; }).join(" and ") + ", at " + esc(g.value) : "") + ".</p>");
    } else if (g.status === "partially_assessed") {
      h.push('<p class="ra-lead">Some dimensions are assessed, but no overall rating is published until every required dimension is.</p>');
    } else {
      h.push('<p class="ra-lead">No dimension has enough evidence yet.</p>');
    }
    // Shared table (#535), mounted after the page renders (see load()): the
    // list is complete, so severity, weight and contribution sort in the
    // browser; it opens in the published order.
    dimsSpec = {
      id: "ra-dims-table", className: "rs-table ra-table", complete: true,
      caption: { title: "Dimensions of the " + snap.model_version + " model as of " + day(snap.as_of) +
        ". Aggregation: " + (snap.aggregation ? label(AGGREGATION, snap.aggregation, "not described here") : "not recorded") + (snap.aggregation === "worst_of" ? "; the worst dimension sets the rating, so there are no weights." : "; contribution = weight × severity, in severity points.") },
      rows: dims,
      rowAttrs: function (d) { return { "data-dim": d.key }; },
      columns: [
        { key: "label", label: "Dimension", rowHeader: true, sort: "text" },
        { key: "status", label: "Status", cell: function (d) {
          var st = stateOf(d);
          return (st ? S.badge(st) : "Observed") + (d.stale_note ? '<span class="rs-reason">' + esc(d.stale_note) + "</span>" : ""); } },
        // The word joiner keeps "0–100" on one line where the name wraps on a phone card.
        { key: "severity", label: "Severity (0–100)", dataLabel: "Severity (0–\u2060100)", quantity: "severity", sort: "number", sortFirst: "descending",
          status: function (d) { var st = stateOf(d); return !S.isUsable(st) || d.severity == null ? { state: st || "insufficient", text: "No value" } : null; } },
        // Weight and contribution are published decimal strings ("0.2", "10.0"),
        // shown exactly as published; the sort reads them as numbers.
        { key: "weight", label: "Weight", className: "num", sort: "number", sortFirst: "descending", cell: function (d) { return d.weight == null ? "n/a" : esc(d.weight); } },
        { key: "contribution", label: "Contribution (points)", className: "num", sort: "number", sortFirst: "descending", attrs: { "data-contribution": "" },
          value: function (d) { return !S.isUsable(stateOf(d)) ? null : d.contribution; },
          cell: function (d) {
            var st = stateOf(d);
            return !S.isUsable(st) || d.contribution == null ? (g.value == null || snap.aggregation === "worst_of" ? "n/a" : S.badge(st || "insufficient", { text: "None" })) : esc(d.contribution); } },
        { key: "input", label: "Input", cell: function (d) {
          var disagree = d.disagreement ? '<span class="rs-reason" data-disagreement>' + S.badge("partial", { text: "Sources disagree" }) + " " +
            esc(d.disagreement.sources.map(function (x) { return x.source + ": " + fmtValueText(x.value, x.unit); }).join(" vs ")) + ". " + esc(d.disagreement.rule) + "</span>" : "";
          // Every input behind the dimension, not only the first.
          var one = function (f) { return esc(f.label) + ": " + (f.withheld_under_licence ? S.badge("withheld", { text: "Not shown" }) : f.value == null ? S.badge(stateOf(f) || "insufficient", { text: "No value" }) : fmtValue(f.value, f.unit) + (stateOf(f) ? " " + S.badge(stateOf(f)) : "")) +
            '<span class="rs-sub">' + esc(f.source) + (f.window ? " · window " + esc(span(f.window)) : "") + (f.observed_at ? " · observed " + when(f.observed_at) : "") + "</span>"; };
          return (d.features.length > 1 ? '<ul class="ra-inputs">' + d.features.map(function (f) { return "<li data-input>" + one(f) + "</li>"; }).join("") + "</ul>" : one(d.features[0] || {})) + disagree; } },
        { key: "evidence", label: "Evidence", cell: function (d) {
          return d.evidence_ids.length ? d.evidence_ids.map(function (id) { return '<a href="#' + esc(id) + '" class="rs-id"' + idText(id) + "</a>"; }).join("<br>")
            : S.badge(stateOf(d) || "insufficient", { text: "No evidence" }); } },
      ],
    };
    // The static string keeps the page complete before mount() wires the sort buttons.
    h.push('<div id="ra-dims">' + window.DefiTable.html(dimsSpec) + "</div></section>");
    return h.join("");
  }

  // ---- Evidence -----------------------------------------------------------------
  function evidence(snap) {
    var items = snap.evidence || [];
    var h = ['<section aria-labelledby="ra-evidence-h"><h2 id="ra-evidence-h">Evidence</h2>'];
    if (!items.length) {
      h.push(S.block(snap.rating.withheld_reason === "override_withholding" ? "withheld" : "empty", { title: "Evidence",
        detail: snap.rating.withheld_reason === "override_withholding" ? "Evidence is not shown while a reviewer withholds this rating."
          : snap.rating.coverage != null && Number(snap.rating.coverage) === 0 ? "No evidence has been collected for this asset yet." : "No evidence is shown for this rating." }));
      return h.join("") + "</section>";
    }
    // Shared table (#535): complete list, API order, no client sort needed.
    h.push(window.DefiTable.html({
      id: "ra-evidence-table", className: "rs-table ra-table", complete: true,
      caption: { title: items.length + " evidence item" + (items.length === 1 ? "" : "s") + " behind the snapshot of " + day(snap.as_of) },
      rows: items,
      rowAttrs: function (e) { return { id: e.id, tabindex: "-1" }; },
      columns: [
        { key: "summary", label: "Item", rowHeader: true, cell: function (e) { return evTitle(e.summary) + '<span class="rs-sub rs-id"' + idText(e.id) + "</span>"; } },
        { key: "type", label: "Type", cell: function (e) { return esc(label(EV_TYPE, e.type, "Other source")); } },
        { key: "source", label: "Source", cell: function (e) { return esc(e.source) + (e.doc_url ? ' <a class="rs-sub" href="' + esc(e.doc_url) + '">Source notes</a>' : ""); } },
        { key: "observed_at", label: "Observed", cell: function (e) { return when(e.observed_at); } },
        { key: "ingested_at", label: "Ingested", cell: function (e) { return when(e.ingested_at); } },
        { key: "status", label: "Status", cell: function (e) {
          return (e.withheld_under_licence ? S.badge("withheld", { text: "Not shown" }) : stateOf(e) ? S.badge(stateOf(e)) : "Observed") + (e.role === "counterevidence" ? " " + S.badge("partial", { text: "Counterevidence" }) : ""); } },
      ],
    }));
    h.push("</section>");
    return h.join("");
  }

  // ---- Timeline -----------------------------------------------------------------
  function attributionLabel(a) {
    if (!a) return "";
    var parts = [];
    if (a.model_change) parts.push("Model-driven");
    if (a.input_change) parts.push("Input-driven");
    if (a.coverage_change) parts.push("Coverage");
    return parts.length ? '<span class="ra-attr" data-attribution="' + esc(parts.join(" ")) + '">' + esc(parts.join(" and ")) + "</span>" : "";
  }
  function timeline(tl, filter) {
    var events = (tl && tl.events) || [];
    var gaps = (tl && tl.coverage && tl.coverage.gaps) || [];
    var h = ['<section aria-labelledby="ra-tl-h"><h2 id="ra-tl-h">Timeline</h2>'];
    if (tl && tl.unavailable) {
      h.push(S.block("unavailable", { title: "Timeline", detail: tl.unavailable,
        rely: "The snapshot above is complete without it." }));
      if (!events.length) return h.join("") + "</section>";
    }
    if (!events.length && !gaps.length) {
      h.push(S.block("empty", { title: "Timeline", detail: "Nothing has been recorded for this asset yet." }));
      return h.join("") + "</section>";
    }
    var types = events.map(function (e) { return e.type; }).filter(function (t, i, a) { return a.indexOf(t) === i; });
    h.push('<fieldset class="ra-filter"><legend>Show event types</legend>' + types.map(function (t) {
      return '<label><input type="checkbox" name="tl-type" value="' + esc(t) + '"' + (!filter || filter.indexOf(t) >= 0 ? " checked" : "") + "> " + esc(label(TL_TYPE, t, "Other change")) + "</label>";
    }).join("") + "</fieldset>");
    var items = events.filter(function (e) { return !filter || filter.indexOf(e.type) >= 0; }).map(function (e) { return { at: e.occurred_at, e: e }; })
      .concat(gaps.map(function (g) { return { at: g.from, gap: g }; }));
    // Published order: events come time-ordered from the source; gaps are
    // placed at their start so the interval reads in sequence.
    items.sort(function (x, y) { return x.at < y.at ? -1 : x.at > y.at ? 1 : 0; });
    if (tl.older) h.push('<p class="rs-sub">Only the latest ' + events.length + " events are shown.</p>");
    h.push('<ol class="ra-tl" aria-label="Events, oldest first">');
    items.forEach(function (it) {
      if (it.gap) {
        h.push('<li class="ra-tl__gap" data-gap>' + S.badge("unavailable", { text: "Coverage gap" }) + " " + when(it.gap.from) + " to " + (it.gap.to ? when(it.gap.to) : "now") +
          '<span class="rs-sub">' + esc(it.gap.reason) + ". Nothing was observed in this interval; it is not a flat line.</span></li>");
        return;
      }
      var e = it.e;
      h.push('<li data-type="' + esc(e.type) + '">' + when(e.occurred_at) + ' <strong>' + esc(label(TL_TYPE, e.type, "Other change")) + "</strong> " + attributionLabel(e.attribution) +
        '<span class="ra-tl__sum">' + esc(e.summary) + "</span>" +
        (e.amends ? '<span class="rs-sub">Amends an earlier entry; both are kept.</span>' : "") +
        (e.snapshot_id ? '<a class="rs-sub" href="' + esc(selfHref({ as_of: day(e.occurred_at), snapshot: e.snapshot_id })) + '">View this asset as of ' + esc(day(e.occurred_at)) +
          (e.recorded_at && day(e.recorded_at) !== day(e.occurred_at) ? ", published " + esc(day(e.recorded_at)) : "") + "</a>" : "") + "</li>");
    });
    h.push("</ol></section>");
    return h.join("");
  }

  // ---- Page -----------------------------------------------------------------------
  function setTitle(t) {
    $("ra-title").textContent = t;
    $("ra-crumb").textContent = t;
    // Name only: a withheld rating must not leak a number through the tab.
    document.title = t + " — asset research — DeFi Scoring";
  }

  // Peers (#219): the published peer group for this asset's class, each
  // with a link to a two-asset comparison. Peers are listed in the order the
  // source returns them (cohort rank); the list does not rate them.
  var COMPARE = "/research/compare/";
  function compareHref(ids, asOf) {
    return COMPARE + "?ids=" + ids.map(encodeURIComponent).join("%2C") + (asOf ? "&amp;as_of=" + esc(asOf) : "");
  }
  async function peersSection(a, asOf) {
    var h = ['<section aria-labelledby="ra-peers-h" data-section="peers"><h2 id="ra-peers-h">Peers</h2>'];
    var pr = await SRC.peers(a.asset_id, asOf);
    if (!pr.ok) {
      h.push(S.block("unavailable", { title: "Peers", detail: pr.unserved ? pr.message : undefined, missing: pr.unserved ? undefined : pr.message, rely: "The rest of this page does not depend on it." }));
    } else if (pr.status === "no_peer_group") {
      h.push(S.block("empty", { title: "Peers", detail: "No peer group is published for this asset's class, so no peers are suggested. A comparison with any other asset will say it is across groups." }));
      h.push('<p><a href="' + compareHref([a.asset_id], asOf) + '" data-compare="self">Open the comparison page with ' + esc(a.name) + "</a></p>");
    } else {
      var g = pr.peer_group, list = pr.peers;
      h.push('<p class="ra-lead">' + esc(a.name) + " is in the <strong>" + esc(g.name) + "</strong> peer group: " + esc(g.definition) + "." +
        (g.definition_url ? ' <a href="' + esc(g.definition_url) + '">How peer groups are defined</a>' : "") + "</p>");
      if (!list.length) {
        h.push(S.block("empty", { title: "Peers", detail: "No other asset is in this peer group yet." }));
      } else {
        h.push('<ul class="ra-peers">' + list.map(function (x) {
          var r = x.rating_summary || {};
          return '<li data-peer="' + esc(x.asset_id) + '"><a href="/research/asset/?id=' + esc(x.asset_id) + (asOf ? "&amp;as_of=" + esc(asOf) : "") + '">' + esc(x.name) + "</a> " +
            '<span class="rs-sub" style="display:inline">' + esc(x.symbol) + (x.rank != null ? " · #" + esc(x.rank) + " in cohort" : "") +
            "</span> " + cite(x.asset_id, r, x.name, null, x.critical_condition) + " " +
            '<a class="rs-btn rs-btn--small" href="' + compareHref([a.asset_id, x.asset_id], asOf) + '">Compare<span class="defi-sr-only"> ' + esc(a.name) + " with " + esc(x.name) + "</span></a></li>";
        }).join("") + "</ul>");
        var pick = [a.asset_id].concat(list.slice(0, SRC.MAX_COMPARE - 1).map(function (x) { return x.asset_id; }));
        h.push('<p><a href="' + compareHref(pick, asOf) + '" data-compare="group">Compare ' + esc(a.name) + " with " + (pick.length - 1) + " peer" + (pick.length === 2 ? "" : "s") + "</a>" +
          (list.length > pick.length - 1 ? ' <span class="rs-sub" style="display:inline">(the first ' + (pick.length - 1) + " listed; at most " + SRC.MAX_COMPARE + " assets side by side)</span>" : "") + "</p>");
      }
    }
    return h.join("") + "</section>";
  }

  function asOfSelector(ans) {
    if (!ans.snapshots || ans.snapshots.length < 2) return "";
    var cur = ans.snapshot ? day(ans.snapshot.as_of) : "";
    return '<div class="rs-field ra-asof"><label for="ra-asof">Snapshot</label><select id="ra-asof">' + ans.snapshots.map(function (d, i) {
      return '<option value="' + esc(d) + '"' + (d === cur ? " selected" : "") + ">" + esc(d) + (i === 0 ? " (most recent)" : "") + "</option>";
    }).join("") + "</select></div>";
  }

  async function symbolList(sym, my) {
    setTitle("Ticker " + sym);
    var body = $("ra-body"), list;
    try { list = await SRC.bySymbol(sym); } catch (e) {
      if (my !== seq) return false;
      S.render($("ra-banners"));
      S.render(body, "unavailable", { title: "Ticker " + sym, missing: "The ticker could not be looked up.", rely: "This does not mean no asset carries it.", view: view, action: { label: "Try again", href: location.href } });
      return;
    }
    if (my !== seq) return false; // a newer load owns the page
    S.render($("ra-banners"));
    body.removeAttribute("aria-busy");
    if (!list.length) {
      S.render(body, "empty", { title: "Ticker " + sym, detail: "No asset in the dataset carries this ticker.", action: { label: "Search the index", href: "/research/?q=" + encodeURIComponent(sym) }, view: view });
      return;
    }
    body.innerHTML = '<p class="ra-lead">' + list.length + " asset" + (list.length === 1 ? " carries" : "s carry") + " the ticker <strong>" + esc(sym) +
      "</strong>. A ticker is not an identifier, so pick the asset you mean:</p><ul class=\"ra-disambig\">" + list.map(function (x) {
        return '<li><a href="' + esc(selfHref({ id: x.asset_id })) + '">' + esc(x.name) + '</a> <span class="rs-sub"><span class="rs-id">' + esc(x.asset_id) + "</span> · " + esc(SRC.classes(x.classes) || "Class not recorded") + "</span></li>";
      }).join("") + "</ul>";
    S.announce(view, list.length + " assets match ticker " + sym + ".");
  }

  // A dated or named rating that no longer applies says so beside its date.
  function ended(ans) {
    var withdrawn = ans.snapshot.model_withdrawn;
    return !withdrawn && !ans.not_in_force ? "" : ' <span data-not-in-force><strong>Not in force now.</strong>' + (withdrawn ? " The model version behind this rating was withdrawn." : "") +
      (ans.not_in_force === "none" ? " No rating of this asset is in force." : ans.not_in_force ? " The current rating was set back to an earlier one." : "") + "</span>";
  }

  // What was not found: the asset, or what the link asks of an asset that exists.
  function missingTitle(ans, asOf) {
    return ans.reason !== "not-found" ? "Asset unavailable" : ans.lacks === "day" ? "No snapshot on or before " + asOf : ans.lacks === "record" ? "No record on or before " + asOf
      : ans.lacks === "date" ? "Date not understood" : ans.lacks === "snapshot" ? "Snapshot not found" : "Asset not found";
  }

  var tlFilter = null, last = null, dimsSpec = null;
  var seq = 0; // the newest load; an answer for an older address is dropped
  async function load() {
    var my = ++seq;
    // An identifier copied from a sentence brings a space or its last mark along.
    var p = qs(), id = (p.get("id") || "").trim().replace(/[.,;]+$/, ""), asOf = p.get("as_of"), named = p.get("snapshot"), sym = p.get("symbol");
    var body = $("ra-body");
    // The loading block stands where the first notice will, above an empty body,
    // so that nothing on screen moves when the asset lands (#537).
    body.innerHTML = "";
    body.setAttribute("aria-busy", "true");
    S.render($("ra-banners"), "loading", { title: "Asset", view: view });
    if (!id && sym) return symbolList(sym, my);
    var ans = await SRC.asset(id, asOf, named);
    if (my !== seq) return false; // a newer load owns the page
    S.render($("ra-banners"));
    // No registry record under an asset that is not there (research-asset.css). One
    // that exists keeps it: only the snapshot asked for is missing.
    view.toggleAttribute("data-not-found", ans.reason === "not-found" && !(ans.asset && ans.lacks));
    view.toggleAttribute("data-no-snapshot", !!(ans.asset && ans.lacks));
    if (!ans.ok) {
      body.removeAttribute("aria-busy");
      setTitle(missingTitle(ans, asOf));
      // A name or ticker typed where an identifier belongs can be searched for. The
      // index does not search a whole identifier it lacks, nor a contract address.
      var typed = ans.reason === "not-found" && ans.resolver && id && !/^((ast|col)_[0-9a-z]{26}|0x[0-9a-f]+)$/i.test(id);
      S.render(body, ans.reason === "not-found" ? "empty" : "unavailable", { title: "Asset", view: view,
        detail: ans.reason === "not-found" ? ans.message : undefined, missing: ans.reason === "not-found" ? null : ans.message,
        rely: ans.reason === "not-found" ? null : "No rating is shown rather than guessed.",
        action: ans.reason !== "not-found" ? { label: "Try again", href: location.href }
          : ans.lacks === "record" ? { label: "Look it up without a date", href: selfHref({ as_of: null }) }
          : ans.snapshots ? { label: "Open the most recent snapshot", href: selfHref({ as_of: null }) }
          : typed ? { label: 'Search the index for "' + id + '"', href: ans.resolver } : { label: "Back to the index", href: "/research/" } });
      // The block takes one action.
      if (typed) body.querySelector(".defi-state__action").insertAdjacentHTML("afterend", '<p class="defi-state__action"><a href="/research/">Back to the index</a></p>');
      return;
    }
    last = ans;
    var a = ans.asset, snap = ans.snapshot;
    if (named && !asOf && snap) asOf = day(snap.as_of);
    setTitle(a.name + (a.symbol && a.symbol !== a.name ? " (" + a.symbol + ")" : ""));
    var b = [];
    if (ans.demo) {
      b.push(S.line("demo", { detail: "Invented asset and figures, not market data. Nothing here is a live rating.",
        more: "This is a sample data set" + (snap ? " dated " + day(snap.as_of) : "") + ". The layout, labels and states are the ones live data will use." }));
    }
    if (a.lifecycle && a.lifecycle.status === "tombstoned") {
      b.push('<div class="rs-historical" data-banner="tombstoned"><strong>This identifier is retired.</strong> ' + esc(a.lifecycle.reason) + " on " + esc(a.lifecycle.date) + ". " +
        (a.lifecycle.successor_id ? 'Its successor is <a href="/research/asset/?id=' + esc(a.lifecycle.successor_id) + '">' + esc(a.lifecycle.successor_name || a.lifecycle.successor_id) + "</a>." : "") + "</div>");
    } else if (snap && ans.currency_unknown) {
      b.push('<div class="rs-historical" data-banner="unknown"><strong>Dated view.</strong> Whether a newer rating exists could not be checked.' + ended(ans) + ' <a href="' + esc(selfHref({ as_of: null })) + '">Go to the most recent snapshot</a></div>');
    } else if (snap && !ans.latest) {
      b.push('<div class="rs-historical" data-banner="historical"><strong>Historical snapshot</strong> ' + (named ? "" : "in force on " + esc(asOf) + ", ") + (snap.published_at ? "published " + when(snap.published_at) + ", " : "") + "dated " + when(snap.as_of) +
        (ans.superseded_by ? '. <span data-superseded>A newer rating, dated ' + when(ans.superseded_by.as_of) + ", has been published</span>" : "") + "." + ended(ans) + ' <a href="' + esc(selfHref({ as_of: null })) + '">Go to the most recent snapshot</a></div>');
    }
    $("ra-banners").innerHTML = b.join("");
    dimsSpec = null;
    var html = [asOfSelector(ans)];
    if (snap) html.push(rating(snap, ans));
    if (window.DefiWatch && !(a.lifecycle && a.lifecycle.status === "tombstoned")) html.push('<div class="ra-actions">' + window.DefiWatch.html({ asset_id: a.asset_id, name: a.name }) + "</div>");
    html.push(facts(a, snap));
    if (snap) {
      if (hasRecord(snap)) html.push(drivers(snap), evidence(snap));
      // Peers load on their own (#537): on a phone their requests took ~2.5 s
      // after the asset answer, and the whole page waited for them. The section
      // is busy in place until they land; nothing above it moves.
      html.push('<section aria-labelledby="ra-peers-h" data-section="peers" id="ra-peers" aria-busy="true"><h2 id="ra-peers-h">Peers</h2>' +
        S.block("loading", { title: "Peers" }) + "</section>");
      if (hasRecord(snap)) html.push(exportSection(ans));
    }
    html.push(timeline(ans.timeline, tlFilter));
    body.removeAttribute("aria-busy");
    body.innerHTML = html.join("");
    if (snap) {
      peersSection(a, asOf).then(function (out) {
        var host = $("ra-peers");
        if (my !== seq || !host) return; // a newer load owns the page
        host.outerHTML = out;
      }).catch(function (e) {
        var host = $("ra-peers");
        if (my !== seq || !host) return;
        host.removeAttribute("aria-busy");
        console.warn("[research] peers: " + e.message);
        host.innerHTML = '<h2 id="ra-peers-h">Peers</h2>' + S.block("unavailable", { title: "Peers", missing: "Peers could not be shown.", rely: "The rest of this page does not depend on it." });
      });
    }
    var dimsHost = $("ra-dims");
    if (dimsHost && dimsSpec) window.DefiTable.mount(dimsHost, dimsSpec);
    S.announce(view, a.name + " loaded" + (snap ? ", snapshot " + day(snap.as_of) : "") + ".");
  }

  function exportSection(ans) {
    var s = ans.snapshot;
    return '<section aria-labelledby="ra-export-h" data-section="export"><h2 id="ra-export-h">Export this snapshot</h2>' +
      '<p class="ra-lead">The evidence behind snapshot <span class="rs-id">' + esc(s.snapshot_id) + "</span> (" + esc(String(s.as_of).slice(0, 10)) + ", model " + esc(s.model_version) + ")" +
      " as JSON or CSV. Every value carries its unit, observation time, source and status. Sources whose licence forbids redistribution are left out and named." +
      (ans.superseded_by ? " <strong>This snapshot has been superseded</strong>; the export is of this snapshot as published." : "") +
      (ans.demo ? " Demo data: the export says so." : "") + "</p>" +
      // Live: the API's own file, built by this module on the server with the licence register applied.
      (ans.downloads ? '<p class="rc-picker">' + ["json", "csv"].map(function (f) {
        return '<a class="rs-btn' + (f === "csv" ? " rs-btn--ghost" : "") + '" download href="' + esc(ans.downloads[f]) + '">Download ' + f.toUpperCase() + '<span class="defi-sr-only"> for ' + esc(ans.asset.name) + "</span></a>";
      }).join(" ") + "</p></section>" :
      '<div class="rc-picker"><button type="button" class="rs-btn" data-export="json">Download JSON<span class="defi-sr-only"> for ' + esc(ans.asset.name) + "</span></button> " +
      '<button type="button" class="rs-btn rs-btn--ghost" data-export="csv">Download CSV<span class="defi-sr-only"> for ' + esc(ans.asset.name) + "</span></button></div></section>");
  }

  view.addEventListener("change", function (e) {
    if (e.target && e.target.id === "ra-asof") {
      history.pushState(null, "", selfHref({ as_of: e.target.value }));
      load().then(function (r) { var s = r !== false && $("ra-asof"); if (s) s.focus(); });
    } else if (e.target && e.target.name === "tl-type") {
      tlFilter = [].map.call(view.querySelectorAll('input[name="tl-type"]:checked'), function (i) { return i.value; });
      var sec = $("ra-tl-h").parentNode;
      sec.outerHTML = timeline(last.timeline, tlFilter);
      var box = view.querySelector('input[name="tl-type"][value="' + e.target.value + '"]');
      if (box) box.focus();
      S.announce(view, view.querySelectorAll(".ra-tl li[data-type]").length + " events shown.");
    }
  });
  // The export code loads on the first press (as on the index), so a page view does not carry it.
  view.addEventListener("click", function (e) {
    var b = e.target.closest && e.target.closest("[data-export]");
    if (b) SRC.saveFile(view, b, function (X) { return X.run(b.getAttribute("data-export")); });
  });
  if (window.DefiWatch) window.DefiWatch.wire(view);
  window.addEventListener("popstate", function () { load().then(function (r) { if (r !== false) SRC.focusHeading(true); }); });
  load().then(function () { SRC.focusHeading(); });
})();
