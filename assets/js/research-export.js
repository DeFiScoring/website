/* DeFi Scoring – research-export.js
 *
 * Signed-out evidence export of one published asset snapshot (#222), in JSON
 * and CSV, from the asset detail page.
 *
 * build(answer, register) turns an asset answer from DefiResearchSource
 * (fixture today, GET /api/v1/assets/{id}/evidence when live) into one export
 * object. rows() flattens that object into the CSV's long format, one value
 * per row, so both formats carry the same values by construction and a test
 * can prove it by parsing them back.
 *
 * Rules (#222 acceptance):
 *   - every value carries its unit, observed-at time, source, data status
 *     (#119 words), snapshot identifier and model version;
 *   - a withheld rating exports its reason codes and missing inputs, never a
 *     placeholder number;
 *   - a source whose licence forbids redistribution has its values removed
 *     and replaced by an explicit marker. The licence register decides
 *     which sources; nothing here names one;
 *   - CSV cells that a spreadsheet would read as a formula are neutralised;
 *   - an older snapshot is exported as itself, marked superseded;
 *   - a rating from a withdrawn model version says so in the file (#754).
 */
(function (root) {
  "use strict";

  var EXPORT_VERSION = "1";
  var SEV = "severity points (0–100, higher = more risk)";
  var COLUMNS = ["section", "item", "field", "value", "unit", "status", "reason", "observed_at", "source", "snapshot_id", "model_version"];

  function restricted(register, source) {
    var e = register && register.sources && register.sources[source];
    // A source missing from the register is not cleared for redistribution.
    return !e || e.redistribution !== "allowed";
  }
  function licenceOf(register, source) {
    var e = register && register.sources && register.sources[source];
    return e ? e.licence : "not in the licence register";
  }
  function withheld(register, source) {
    return { withheld_under_licence: true, source: source, licence: licenceOf(register, source) };
  }
  // #119 ruling of 10 December 2026, rule 2: a value whose status is
  // `conflicting` carries no headline number. The disagreeing sources are
  // exported separately, each with its own value.
  function headline(status, value) { return status === "conflicting" || value == null ? null : String(value); }
  function measure(value, unit, extra) {
    var m = { value: value == null ? null : String(value), unit: unit };
    for (var k in extra) if (extra[k] !== undefined) m[k] = extra[k];
    return m;
  }

  // #119 ruling of 10 December 2026, rule 3 (#554): the rating's status uses the
  // v1 data-status vocabulary; the lifecycle word is kept as its own field.
  // A withheld rating keeps its own reason code: it is not relabelled as a
  // licence reason when the snapshot gives another one.
  var RATING_STATUS = { rated: "observed", partially_assessed: "partial", withheld: "unavailable", pending_review: "unavailable" };
  function ratingStatus(lifecycle) { return RATING_STATUS[lifecycle] || "unavailable"; }

  function build(ans, register) {
    var a = ans.asset, s = ans.snapshot, g = s.rating || {};
    var snapId = s.snapshot_id, model = s.model_version;
    var ci = s.cap_inputs || {};
    var input = function (o) {
      if (!o) return null;
      if (o.value != null && restricted(register, o.source)) return withheld(register, o.source);
      return measure(headline(o.status, o.value), o.unit, { status: o.status, reason: o.reason || undefined, observed_at: o.observed_at || null, source: o.source });
    };
    // Values the model derives are dated at the snapshot and sourced to it.
    var derived = function (status, reason) { return { status: status, reason: reason || undefined, observed_at: s.as_of, source: "computed by model " + model }; };
    var missing = [];
    var dims = (s.dimensions || []).map(function (d) {
      var feats = (d.features || []).map(function (f) {
        // A value the server already withheld under licence stays withheld, named; it is not a missing input.
        if (f.withheld_under_licence) return { key: f.key, label: f.label, withheld_under_licence: true, source: f.source, licence: f.licence };
        if (f.value == null) missing.push({ dimension: d.key, input: f.key, label: f.label, status: f.status, reason: f.reason || null });
        // A feature built from several sources (an array) is withheld if any of them is restricted.
        var srcs = [].concat(f.source == null ? [] : f.source);
        var bad = srcs.filter(function (x) { return restricted(register, x); })[0];
        if (f.value != null && (bad !== undefined || !srcs.length)) return Object.assign({ key: f.key, label: f.label }, withheld(register, bad !== undefined ? bad : "(no source recorded)"));
        return { key: f.key, label: f.label, value: headline(f.status, f.value), unit: f.unit, status: f.status,
          reason: f.reason || null, observed_at: f.observed_at || null, source: srcs.join(" + "), window: f.window };
      });
      var out = {
        key: d.key, label: d.label, required: !!d.required, status: d.status, reason: d.reason || null,
        severity: measure(d.severity, SEV, derived(d.status, d.reason)),
        // A model that aggregates without weights (e.g. worst-of) has no weight to report: labelled, never 0.
        weight: measure(d.weight, "share of the overall rating", d.weight == null
          ? { status: "unavailable", reason: "not_weighted" + (typeof s.aggregation === "string" ? ": " + s.aggregation : ""), observed_at: s.as_of, source: "model card " + model }
          : { status: "observed", observed_at: s.as_of, source: "model card " + model }),
        contribution: measure(d.contribution, "severity points", derived(d.contribution == null ? "insufficient" : d.status, d.contribution == null ? (d.reason || g.withheld_reason || "not_aggregated") : d.reason)),
        evidence_ids: d.evidence_ids || [], inputs: feats,
      };
      if (d.disagreement) {
        out.disagreement = { resolution: d.disagreement.resolution, rule: d.disagreement.rule,
          sources: d.disagreement.sources.map(function (x) {
            return restricted(register, x.source) ? withheld(register, x.source)
              : { source: x.source, value: x.value, unit: x.unit, observed_at: x.observed_at || (d.features[0] || {}).observed_at || null };
          }) };
      }
      return out;
    });
    var evidence = (s.evidence || []).map(function (e) {
      var base = { id: e.id, type: e.type, source: e.source, observed_at: e.observed_at, ingested_at: e.ingested_at,
        status: e.status, reason: e.reason || null, role: e.role || "supporting", doc_url: e.doc_url };
      if (restricted(register, e.source)) return Object.assign(base, { summary: null, withheld_under_licence: true, licence: licenceOf(register, e.source) });
      return Object.assign(base, { summary: e.summary });
    });
    var rated = g.value != null;
    var rating = {
      subject_type: a.subject_type || "asset", status: ratingStatus(g.status), lifecycle: g.status || null, direction: g.direction, horizon: g.horizon, as_of: g.as_of,
      band: rated ? g.band : null, confidence: g.confidence || null,
      coverage: measure(g.coverage, "share of rating weight backed by usable inputs", derived("observed")),
      reason_codes: g.withheld_reason ? [g.withheld_reason] : g.status === "pending_review" ? ["pending_review"] : [],
    };
    // #525: the condition travels with every rating state; a snapshot that does not carry the field says so.
    var cc = s.critical_condition;
    rating.critical_condition = cc ? { state: cc.state, codes: cc.codes || [], text: cc.text } : { state: "not_reported", codes: [], text: "critical conditions not reported by this snapshot" };
    // #184: so does every override the published item carries, with its reason code and expiry. A cap changes a
    // severity, so a file that left it out would show a reviewer's floor as the model's own figure.
    rating.overrides = !Array.isArray(s.overrides) ? { state: "not_reported", items: [] }
      : { state: s.overrides.length ? "applied" : "none", items: s.overrides.map(function (o) {
        return { override_id: o.override_id, kind: o.kind, reason_code: o.reason_code, expires_at: o.expires_at,
          dimension: o.dimension_key || null, min_severity: o.min_severity == null ? null : measure(o.min_severity, SEV, derived("observed")) };
      }) };
    if (rated) rating.value = measure(g.value, SEV, derived("observed"));
    if (!rated) rating.missing_inputs = missing;
    return {
      export_version: EXPORT_VERSION,
      demo: !!ans.demo,
      notice: ans.demo ? "Demo data: invented assets and figures from the research fixture, not market data." : null,
      subject: { subject_type: a.subject_type || "asset", asset_id: a.asset_id, name: a.name, symbol: a.symbol, classes: a.classes || [], issuer: a.issuer || null },
      snapshot: { snapshot_id: snapId, as_of: s.as_of, model_version: model, model_card_url: "/methodology/#model-versioning",
        aggregation: s.aggregation, superseded_by: ans.superseded_by || null, model_withdrawn: s.model_withdrawn === true },
      capitalization: {
        value: measure(s.cap_usd, "USD", { status: s.cap_status, reason: s.cap_status === "observed" ? undefined : (s.rank_reason || "budget_exceeded"),
          observed_at: s.cap_as_of || null, source: s.measure ? "computed: " + s.measure.note : "computed: price x circulating supply" }),
        formula: ci.formula || null, price: input(ci.price), circulating_supply: input(ci.circulating_supply),
        rank: measure(s.rank, "rank in cohort by " + (s.measure ? s.measure.noun : "circulating capitalization"), { status: s.rank_status, reason: s.rank_reason || undefined, observed_at: s.as_of, source: "computed: cohort ranking" }),
      },
      rating: rating,
      dimensions: dims,
      evidence: evidence,
      licence_register: register && register.register_version || null,
    };
  }

  // ---- Long format ----------------------------------------------------------
  function rows(x) {
    var R = [], sid = x.snapshot.snapshot_id, mv = x.snapshot.model_version;
    var push = function (section, item, field, m) {
      if (m && typeof m === "object" && m.withheld_under_licence) {
        R.push(row(section, item, field, "", "", "", "withheld_under_licence: " + m.licence, "", m.source));
      } else if (m && typeof m === "object") {
        R.push(row(section, item, field, m.value, m.unit, m.status, m.reason, m.observed_at, m.source));
      } else {
        R.push(row(section, item, field, m, "", "", "", "", ""));
      }
    };
    var row = function (section, item, field, value, unit, status, reason, observed, source) {
      return { section: section, item: item, field: field, value: value == null ? "" : String(value), unit: unit || "", status: status || "",
        reason: reason || "", observed_at: observed || "", source: source || "", snapshot_id: sid, model_version: mv };
    };
    push("subject", x.subject.asset_id, "name", x.subject.name);
    push("subject", x.subject.asset_id, "symbol", x.subject.symbol);
    push("subject", x.subject.asset_id, "subject_type", x.subject.subject_type);
    push("subject", x.subject.asset_id, "classes", x.subject.classes.join(" "));
    push("snapshot", sid, "as_of", x.snapshot.as_of);
    push("snapshot", sid, "superseded_by", x.snapshot.superseded_by ? x.snapshot.superseded_by.snapshot_id : "");
    if (x.snapshot.model_withdrawn) push("snapshot", sid, "model_withdrawn", "true");
    // The file's own identity travels in both formats: a CSV read alone still says what it is.
    push("export", "file", "export_version", x.export_version);
    push("export", "file", "demo", x.demo ? "true" : "false");
    if (x.notice) push("export", "file", "notice", x.notice);
    push("export", "file", "licence_register", x.licence_register || "");
    push("capitalization", "cap", "cap_usd", x.capitalization.value);
    push("capitalization", "cap", "price", x.capitalization.price);
    push("capitalization", "cap", "circulating_supply", x.capitalization.circulating_supply);
    push("capitalization", "cap", "rank", x.capitalization.rank);
    push("rating", "overall", "status", x.rating.status);
    push("rating", "overall", "lifecycle", x.rating.lifecycle || "");
    if (x.rating.value) push("rating", "overall", "value", x.rating.value);
    push("rating", "overall", "band", x.rating.band || "");
    push("rating", "overall", "coverage", x.rating.coverage);
    push("rating", "overall", "confidence", x.rating.confidence || "");
    push("rating", "overall", "critical_condition_state", x.rating.critical_condition.state);
    x.rating.critical_condition.codes.forEach(function (c) { push("rating", "overall", "critical_condition_code", c); });
    push("rating", "overall", "critical_condition_text", x.rating.critical_condition.text);
    push("rating", "overall", "override_state", x.rating.overrides.state);
    x.rating.overrides.items.forEach(function (o) {
      ["kind", "reason_code", "expires_at"].forEach(function (k) { push("override", o.override_id, k, o[k]); });
      if (o.dimension) push("override", o.override_id, "dimension", o.dimension);
      if (o.min_severity) push("override", o.override_id, "min_severity", o.min_severity);
    });
    x.rating.reason_codes.forEach(function (c) { push("rating", "overall", "reason_code", c); });
    (x.rating.missing_inputs || []).forEach(function (m) { R.push(row("rating", m.dimension, "missing_input", m.input, "", m.status, m.reason, "", "")); });
    x.dimensions.forEach(function (d) {
      R.push(row("dimension", d.key, "status", d.status, "", d.status, d.reason, "", ""));
      push("dimension", d.key, "severity", d.severity);
      push("dimension", d.key, "weight", d.weight);
      push("dimension", d.key, "contribution", d.contribution);
      d.inputs.forEach(function (f) {
        if (f.withheld_under_licence) push("input", d.key + "/" + f.key, "value", f);
        else R.push(row("input", d.key + "/" + f.key, "value", f.value, f.unit, f.status, f.reason, f.observed_at, f.source));
      });
      if (d.disagreement) d.disagreement.sources.forEach(function (x2, i) {
        if (x2.withheld_under_licence) push("disagreement", d.key + "#" + i, "value", x2);
        else R.push(row("disagreement", d.key + "#" + i, "value", x2.value, x2.unit, "conflicting", d.disagreement.resolution, x2.observed_at, x2.source));
      });
    });
    x.evidence.forEach(function (e) {
      R.push(row("evidence", e.id, e.role, e.withheld_under_licence ? "" : e.summary, "", e.status,
        e.withheld_under_licence ? "withheld_under_licence: " + e.licence : e.reason, e.observed_at, e.source));
    });
    return R;
  }

  // A cell a spreadsheet would treat as a formula (=, +, -, @, tab, CR)
  // gets a leading apostrophe; quotes are doubled and every cell is quoted.
  // Plain negative numbers are not touched, so values still read as numbers.
  function csvCell(v) {
    var s = v == null ? "" : String(v);
    if (/^[=+\-@\t\r]/.test(s) && !/^-\d+(\.\d+)?$/.test(s)) s = "'" + s;
    return '"' + s.replace(/"/g, '""') + '"';
  }
  function toCSV(x) {
    return [COLUMNS.map(csvCell).join(",")].concat(rows(x).map(function (r) {
      return COLUMNS.map(function (c) { return csvCell(r[c]); }).join(",");
    })).join("\r\n") + "\r\n";
  }
  function toJSON(x) { return JSON.stringify(x, null, 2) + "\n"; }
  function fileName(x, ext) {
    return [x.subject.symbol, x.subject.asset_id, x.snapshot.snapshot_id].join("_").replace(/[^A-Za-z0-9_.-]/g, "-") + "." + ext;
  }

  // ---- Cohort export (#222 scope 3): one ranking snapshot ------------------------
  // The rows the index shows for one snapshot, in the order the source returned
  // them (the index never re-orders), each carrying the snapshot identifier and
  // as-of. A rating with no value exports its status and reason, never a number.
  var COHORT_COLUMNS = ["snapshot_id", "cohort", "as_of", "rank", "rank_status", "rank_reason", "asset_id", "name", "symbol", "classes",
    "cap_usd", "cap_unit", "cap_status", "cap_as_of", "rating_status", "rating_lifecycle", "rating_value", "rating_unit", "band",
    "reason", "confidence", "coverage", "rating_as_of", "model_version", "demo"];
  function str(v) { return v == null ? "" : String(v); }
  function cohortRows(ans, rows) {
    var s = ans.snapshot;
    return (rows || ans.rows || []).map(function (r) {
      var g = r.rating || {}, rated = g.value != null;
      return {
        snapshot_id: str(s.id || s.snapshot_id), cohort: str(s.cohort), as_of: str(s.as_of),
        rank: str(r.rank), rank_status: str(r.rank_status), rank_reason: str(r.rank_reason),
        asset_id: str(r.asset_id), name: str(r.name), symbol: str(r.symbol), classes: (r.classes || []).join(" "),
        cap_usd: str(r.cap_usd), cap_unit: r.cap_usd == null ? "" : "USD", cap_status: str(r.cap_status), cap_as_of: str(r.cap_as_of),
        rating_status: ratingStatus(g.status), rating_lifecycle: str(g.status),
        rating_value: rated ? String(g.value) : "", rating_unit: rated ? SEV : "", band: rated ? str(g.band) : "",
        reason: str(g.withheld_reason || (g.status === "pending_review" ? "pending_review" : "")),
        confidence: str(g.confidence), coverage: str(g.coverage), rating_as_of: str(g.as_of), model_version: str(g.model_version || s.model_version),
        // On every row: a filtered or re-saved sheet must still say the figures are invented.
        demo: String(!!ans.demo),
      };
    });
  }
  // An NFT cohort holds an indicative value (#172) and a real-world asset cohort
  // a value at the issuer's NAV (#171). Its columns are named for
  // it, so the file never carries one under a capitalization heading.
  function column(ans, c) { return ans.measure ? c.replace(/^cap_usd$/, ans.measure.key + "_usd").replace(/^cap_/, ans.measure.key + "_") : c; }
  function cohortCSV(ans, rows) {
    return [COHORT_COLUMNS.map(function (c) { return csvCell(column(ans, c)); }).join(",")].concat(cohortRows(ans, rows).map(function (r) {
      return COHORT_COLUMNS.map(function (c) { return csvCell(r[c]); }).join(",");
    })).join("\r\n") + "\r\n";
  }
  function cohortJSON(ans, rows, filters) {
    var s = ans.snapshot;
    return JSON.stringify({ export_version: EXPORT_VERSION, kind: "cohort_ranking", demo: !!ans.demo,
      notice: ans.demo ? "Demo data: invented assets and figures from the research fixture, not market data." : null,
      snapshot: { snapshot_id: s.id || s.snapshot_id, cohort: s.cohort, as_of: s.as_of, model_version: s.model_version || null, tie_policy: s.tie_policy || null, measure: ans.measure ? ans.measure.key : "circulating_market_cap",
        universe_count: s.universe_count == null ? null : s.universe_count, coverage: s.coverage || null },
      filters: filters || {}, rows: cohortRows(ans, rows).map(function (r) {
        var o = {}; Object.keys(r).forEach(function (k) { o[column(ans, k)] = r[k]; }); return o; }) }, null, 2) + "\n";
  }
  function cohortFileName(ans, ext) {
    var s = ans.snapshot;
    return ["ranking", s.cohort, s.id || s.snapshot_id].join("_").replace(/[^A-Za-z0-9_.-]/g, "-") + "." + ext;
  }

  // ---- Page (asset detail) ----------------------------------------------------
  function esc(s) { return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }
  function section(ans) {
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
      '<p class="rc-picker"><button type="button" class="rs-btn" data-export="json">Download JSON<span class="defi-sr-only"> for ' + esc(ans.asset.name) + "</span></button> " +
      '<button type="button" class="rs-btn rs-btn--ghost" data-export="csv">Download CSV<span class="defi-sr-only"> for ' + esc(ans.asset.name) + "</span></button></p></section>");
  }

  function download(name, type, text) {
    var blob = new Blob([text], { type: type });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url; a.download = name; a.hidden = true;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  // Exports exactly the snapshot named in the URL, fetched afresh, so what is
  // downloaded never comes from a stale render.
  async function run(view, fmt) {
    var S = root.DefiStatus, SRC = root.DefiResearchSource;
    var p = new URLSearchParams(location.search);
    var ans = await SRC.asset(p.get("id"), p.get("as_of"));
    var lic = await SRC.licences();
    if (!ans.ok || !ans.snapshot) { S.announce(view, "Export failed: " + (ans.message || "no snapshot") + "."); return; }
    if (!lic.ok) { S.announce(view, "Export failed: " + lic.message + " Without it, restricted values cannot be left out, so nothing was exported."); return; }
    var x = build(ans, lic.register);
    if (fmt === "csv") download(fileName(x, "csv"), "text/csv;charset=utf-8", toCSV(x));
    else download(fileName(x, "json"), "application/json", toJSON(x));
    S.announce(view, "Exported " + x.subject.symbol + " snapshot " + x.snapshot.as_of.slice(0, 10) + " as " + fmt.toUpperCase() + ", " + rows(x).length + " values.");
  }
  function wire(view) {
    view.addEventListener("click", function (e) {
      var b = e.target.closest && e.target.closest("[data-export]");
      if (b) run(view, b.getAttribute("data-export"));
    });
  }

  root.DefiResearchExport = { EXPORT_VERSION: EXPORT_VERSION, COLUMNS: COLUMNS, RATING_STATUS: RATING_STATUS, build: build, rows: rows, toCSV: toCSV, toJSON: toJSON,
    csvCell: csvCell, fileName: fileName, section: section, wire: wire, download: download,
    COHORT_COLUMNS: COHORT_COLUMNS, cohortRows: cohortRows, cohortCSV: cohortCSV, cohortJSON: cohortJSON, cohortFileName: cohortFileName };
})(typeof window !== "undefined" ? window : globalThis);
