/* DeFi Scoring – model-history.js
 *
 * /methodology/history/ (#252): model history, coverage history and the
 * revision log, from the three public routes that serve them. It only renders
 * records; test/model-history.mjs compares its rows with renderHistory() in
 * validation/lib/history.js, field by field.
 *   ?family=<model family>&cohort=<cohort>
 * Paging is newest first; "Older" follows the route's own links.next.
 * An unreadable route is shown as unavailable, never as an empty history.
 */
(function (root) {
  "use strict";

  var STATUS = { draft: "Draft", shadow: "Shadow", canary: "Canary", active: "Current", retired: "Superseded", rolled_back: "Rolled back" };
  function show(v, unknown) { return v === null || v === undefined ? unknown || "Unknown" : String(v); }
  function esc(s) { return root.DefiTable.parts.esc(s); }

  // A revised overall rating is stored as a record; show its label and severity.
  // Anything else, and any record without both, is shown as it is stored.
  function readable(v) {
    if (v.charAt(0) !== "{") return v;
    try { var o = JSON.parse(v); } catch (e) { return v; }
    return typeof o.label === "string" && typeof o.severity === "number" ? o.label + " (severity " + o.severity + ")" : v;
  }

  function validation(r) {
    if (!r) return "No validation report yet";
    var seen = ". Data " + r.data_range + "; " + r.event_count + " events";
    if (r.status === "insufficient" || r.metric == null) return "Insufficient: below the minimum event count; counts only" + seen;
    return r.metric.name + ": " + r.metric.value + " (horizon " + r.metric.horizon + ")" + seen;
  }

  // Record → displayed row, one function per list.
  var ROWS = {
    model_history: function (p) {
      var unknown = p.effective_date_status === "not_recorded" ? "Not recorded" : "Unknown";
      return {
        subject: p.subject_type + "/" + p.class, version: p.version, status: STATUS[p.status] || p.status,
        effective_from: show(p.effective_from, unknown),
        effective_to: p.effective_to === null && p.effective_from !== null ? "—" : show(p.effective_to, unknown),
        summary: p.summary, validation: validation(p.validation_report),
      };
    },
    versions_without_period: function (v) {
      return { version: v.version, class: v.class, state: STATUS[v.state] || v.state, snapshots: String(v.snapshots),
        first_snapshot_date: v.first_snapshot_date, last_snapshot_date: v.last_snapshot_date };
    },
    coverage_history: function (r) {
      return {
        snapshot_date: r.snapshot_date, cohort: r.cohort + "/" + r.chain, eligible: show(r.eligible), rated: show(r.rated),
        withheld: r.withheld ? Object.keys(r.withheld).map(function (k) { return k + ": " + r.withheld[k]; }).join("; ") || "0" : "Unknown",
        excluded: show(r.excluded), unranked: show(r.unranked), entity_coverage: show(r.entity_coverage),
        cap_weighted_coverage: show(r.cap_weighted_coverage),
        note: r.status === "unknown" ? r.reason + "; last complete cohort " + r.served_cohort_date + " still published" : "",
      };
    },
    revisions: function (r) {
      return { revised_at: r.revised_at, snapshot_date: r.snapshot_date, subject: r.subject, field: r.field,
        superseded_value: show(r.superseded_value), new_value: show(r.new_value), reason: show(r.reason, "Not recorded"), explanation: r.explanation };
    },
  };
  var COLUMNS = {
    model_history: [["version", "Version"], ["subject", "Subject"], ["status", "Status"], ["effective_from", "Effective from"], ["effective_to", "Effective to"], ["summary", "Change"], ["validation", "Validation"]],
    versions_without_period: [["version", "Version"], ["class", "Class"], ["state", "State now"], ["snapshots", "Snapshots served"], ["first_snapshot_date", "First"], ["last_snapshot_date", "Last"]],
    coverage_history: [["snapshot_date", "Snapshot"], ["cohort", "Cohort"], ["eligible", "Eligible"], ["rated", "Rated"], ["withheld", "Withheld"], ["excluded", "Excluded"], ["unranked", "Unranked"], ["entity_coverage", "Entity coverage"], ["cap_weighted_coverage", "Cap-weighted coverage"], ["note", "Note"]],
    revisions: [["revised_at", "Revised"], ["snapshot_date", "Snapshot"], ["subject", "Subject"], ["field", "Field"], ["superseded_value", "Superseded value"], ["new_value", "New value"], ["reason", "Reason"], ["explanation", "Why"]],
  };

  function rows(section, records) { return records.map(ROWS[section]); }
  function table(section, records, id, title) {
    return root.DefiTable.html({
      id: id, className: "rs-table", caption: { title: title }, rows: rows(section, records),
      columns: COLUMNS[section].map(function (c, i) {
        return { key: c[0], label: c[1], rowHeader: i === 0, attrs: { "data-field": c[0] },
          cell: function (r) { return esc(r[c[0]] === "" ? "—" : /_value$/.test(c[0]) ? readable(r[c[0]]) : r[c[0]]); } };
      }),
    });
  }
  function began(d) {
    return d.recording_started ? "<p>Recording began " + esc(d.recording_started) + ". Earlier dates were not recorded.</p>" : "";
  }

  function models(d) {
    var h = d.model_history.length ? began(d) + table("model_history", d.model_history, "mh-models", "When each version was in use")
      : "<p data-empty>No version of this model has been in use yet.</p>";
    if (d.versions_without_period.length) {
      h += "<p>These versions rated some published items in a trial but never replaced the version in use.</p>" +
        table("versions_without_period", d.versions_without_period, "mh-trial", "Versions used only in a trial");
    }
    if (d.documented_history.length) {
      h += "<p>Versions described in the methodology before dates were recorded.</p>" +
        table("model_history", d.documented_history, "mh-documented", "Earlier documentation of this model");
    }
    return h;
  }
  function coverage(d) {
    return d.coverage_history.length ? began(d) + table("coverage_history", d.coverage_history, "mh-coverage", "Coverage on each snapshot date")
      : "<p data-empty>No rating snapshot has been published for this cohort yet.</p>";
  }
  function revisions(d) {
    return d.revisions.length ? table("revisions", d.revisions, "mh-revisions", "Published values that were changed")
      : "<p data-empty>No published snapshot of this cohort has been revised.</p>";
  }

  root.DefiModelHistory = { rows: rows, readable: readable, models: models, coverage: coverage, revisions: revisions };

  /* ---------------- page ---------------- */
  var doc = root.document;
  var view = doc && doc.getElementById("model-history");
  if (!view || !root.DefiStatus || !root.DefiApi) return;
  var S = root.DefiStatus, api = root.DefiApi.create({ mode: "live", base: root.DEFI_API_BASE || "" });
  var form = doc.getElementById("mh-form"), q = new URLSearchParams(root.location.search);
  ["family", "cohort"].forEach(function (k) {
    var want = q.get(k);
    if (want && Array.prototype.some.call(form.elements[k].options, function (o) { return o.value === want; })) form.elements[k].value = want;
  });
  var family = form.elements.family.value, cohort = form.elements.cohort.value;

  function say(m) { S.announce(view, m); }
  async function load(id, title, call, render, params, focus) {
    var el = doc.getElementById(id);
    S.render(el, "loading", { title: title, view: view });
    var r = await call(params);
    el.removeAttribute("aria-busy");
    if (!r.ok) {
      el.innerHTML = S.block("unavailable", { title: title, missing: "This history could not be read. It is not empty.",
        rely: "The other tables on this page are read separately.", action: { label: "Try again", href: root.location.href } });
      return title + " unavailable.";
    }
    el.innerHTML = render(r.data);
    var before = r.links && r.links.next ? new URLSearchParams(r.links.next.split("?")[1]).get("before") : null;
    if (before || params.before) {
      var nav = doc.createElement("p");
      [[before, "Older", { before: before }], [params.before, "Newest", {}]].forEach(function (b) {
        if (!b[0]) return;
        var btn = doc.createElement("button");
        btn.type = "button"; btn.className = "rs-btn"; btn.textContent = b[1]; btn.setAttribute("aria-label", b[1] + ": " + title.toLowerCase());
        btn.addEventListener("click", function () { load(id, title, call, render, { cohort: cohort, before: b[2].before }, true).then(say); });
        nav.appendChild(btn);
      });
      el.appendChild(nav);
    }
    // The pressed button is gone; keep the reader at this table.
    if (focus) { el.setAttribute("tabindex", "-1"); el.focus(); }
    return title + " loaded.";
  }
  // One message for the first load: three at once would talk over each other.
  Promise.all([
    load("mh-model-body", "Model history", api.modelHistory, models, { family: family }),
    load("mh-coverage-body", "Coverage history", api.coverageHistory, coverage, { cohort: cohort }),
    load("mh-revision-body", "Revisions", api.revisions, revisions, { cohort: cohort }),
  ]).then(function (m) { say(m.join(" ")); });
})(typeof window !== "undefined" ? window : globalThis);
