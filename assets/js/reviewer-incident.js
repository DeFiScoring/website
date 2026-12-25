/* DeFi Scoring – reviewer-incident.js
 *
 * Reviewer incident view (#225 frames; data #232/#234/#235) at
 * /research/review/incident/?id=inc_…  It renders session 11's reviewer
 * handler outputs (PR #422, docs/data-contracts/reviewer-api.md; payloads in
 * test/fixtures/reviewer-api/payloads.golden.json) and sends actions. State
 * changes, scope checks, CAS and the append-only history are the server's.
 *
 * Routes it calls (proposed to session 11; #422 has handlers, no routes):
 *   GET  /api/v1/review/incidents/{id}                → { incident }
 *   POST /api/v1/review/incidents/{id}/actions        If-Match: <version>
 *        { type: acknowledge|disposition|reopen, code?, reason?, follow_up_at? }
 *        → { incident, audit } | 401 | 403 out_of_scope | 404 | 409 stale_version
 *          { current_version } | 409 invalid_transition | 422 code_required |
 *          reason_required | invalid_follow_up_at
 *   POST /api/v1/review/incidents/{id}/attribution/replay → { matches, stored, replayed }
 *   GET  /api/v1/review/incidents/{id}/reports        → { reports[], can_make }
 *   POST /api/v1/review/incidents/{id}/reports        If-Match: <version>  { request_key } → { report, incident }
 *   GET  /api/v1/review/history?ref=incident:{id}     → { entries[], chain }
 *
 * Rules kept: the attribution parts are shown with their sum and the page
 * says so if they do not add up; a refused action is shown in the history,
 * not hidden; after a stale-version refusal the reviewer's entries are kept;
 * a broken hash chain is an error. No browser storage is written.
 */
(function (root) {
  "use strict";

  var MINUS = "−";
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function when(ms) {
    if (ms == null) return "not set";
    var d = new Date(typeof ms === "number" ? ms : Date.parse(ms));
    return isNaN(d) ? String(ms) : d.toISOString().slice(0, 16).replace("T", " ") + " UTC";
  }
  function signed(n) { return n == null ? "no value" : (n > 0 ? "+" : n < 0 ? MINUS : "") + Math.abs(n); }

  var CODES = ["market_movement", "model_revision", "evidence_loss", "data_error", "false_positive", "unresolved", "escalated"];
  var CODE_LABEL = {
    market_movement: "Market movement", model_revision: "Model revision", evidence_loss: "Evidence lost",
    data_error: "Data error", false_positive: "False positive", unresolved: "Unresolved", escalated: "Escalated"
  };
  var STATUS_LABEL = { open: "Open", acknowledged: "Acknowledged", dispositioned: "Dispositioned", reopened: "Reopened" };
  var REFUSED = {
    out_of_scope: "refused: outside the reviewer's scope",
    not_found: "refused: not visible to this user",
    code_required: "refused: no disposition code",
    reason_required: "refused: no reason given",
    stale_version: "refused: someone else changed it first",
    invalid_transition: "refused: not allowed from that status",
    invalid_follow_up_at: "refused: follow-up date not valid"
  };
  var ACTION_LABEL = { acknowledge: "Acknowledged", disposition: "Dispositioned", reopen: "Reopened", create: "Opened", event_added: "Event added", assign: "Assignment changed", replay_attribution: "Attribution replayed", attach_report: "Report attached" };
  var EVENT_LABEL = { rating_changed: "Rating changed band", coverage_lost: "Rating lost: data is missing", coverage_restored: "Rating is back", override_expired: "Override expired" };
  var NO_RATING = { coverage: "This incident says that data went missing. It does not say that the rating changed.", override: "This incident says that an override expired. It does not say that the rating changed." };

  /* ---------- attribution ---------- */
  // Through the shared table (#535): complete lists in the stored order, not sortable.
  function deltaCol(key, label) {
    return { key: key, label: label, className: "pf-num", cell: function (r) { return esc(signed(r[key])); } };
  }
  function table(t) {
    return root.DefiTable.html(Object.assign({ plain: true, complete: true }, t, { caption: { text: t.caption }, region: { className: "ri-scroll", label: t.label }, tableAttrs: t.status ? { "data-attribution": t.status } : null }));
  }
  function attribution(a, kind) {
    if (!a && NO_RATING[kind]) return '<p data-attribution="not-asserted">' + NO_RATING[kind] + "</p>";
    if (!a) return '<p data-attribution="none">No attribution is stored for this incident.</p>';
    var h = '<p class="ri-change">Rating <strong>' + esc(a.before && a.before.rating) + " → " + esc(a.after && a.after.rating) + "</strong> (" + esc(signed(a.total_delta)) + "). " +
      "Snapshot " + esc(a.before && a.before.snapshot_id) + " (model " + esc(a.before && a.before.model_version) + ") → " +
      esc(a.after && a.after.snapshot_id) + " (model " + esc(a.after && a.after.model_version) + ").</p>";
    if (a.status === "unavailable") return h + '<p data-attribution="unavailable">Attribution not available: ' + esc(a.reason || "no reason given") + ".</p>";
    var sum = (a.model_delta || 0) + (a.coverage_delta || 0) + (a.input_delta || 0);
    var adds = sum === a.total_delta;
    h += table({ id: "ri-attr", className: "pf-table ri-attr", label: "Attribution of the change", caption: "What the change is made of (" + a.method + ")", status: a.status,
      rows: [{ part: "model", name: "Model revision", delta: a.model_delta }, { part: "coverage", name: "Coverage", delta: a.coverage_delta }, { part: "inputs", name: "Input values", delta: a.input_delta }],
      foot: [{ part: "total", name: "Total", delta: a.total_delta }],
      rowAttrs: function (r) { return { "data-part": r.part }; },
      columns: [{ key: "name", label: "Cause", rowHeader: true }, deltaCol("delta", "Change")] });
    h += adds ? '<p class="ri-note" data-sum="ok">The three parts add up to the total.</p>'
      : '<p class="ri-error" role="alert" data-sum="mismatch">The parts add up to ' + esc(signed(sum)) + ", not " + esc(signed(a.total_delta)) + ". This attribution is inconsistent; do not rely on it.</p>";
    if (a.status === "partial") h += '<p data-attribution-partial>Partial: some dimensions could not be attributed (listed below).</p>';
    var cc = a.coverage_changes || {};
    if ((cc.lost || []).length || (cc.gained || []).length) {
      h += '<p data-coverage-changes>' + ((cc.lost || []).length ? "Inputs no longer covered: " + esc(cc.lost.join(", ")) + ". " : "") +
        ((cc.gained || []).length ? "Inputs newly covered: " + esc(cc.gained.join(", ")) + "." : "") + "</p>";
    }
    var dims = a.by_dimension || [];
    if (dims.length) {
      h += table({ id: "ri-dims", className: "pf-table", label: "Attribution by dimension", caption: "By dimension", rows: dims,
        rowAttrs: function (d) { return { "data-dimension": d.dimension }; },
        span: function (d) { return d.status === "unavailable" ? "Not attributed: " + esc(d.reason || "unavailable") : null; },
        columns: [{ key: "dimension", label: "Dimension", rowHeader: true }, deltaCol("total_delta", "Total"), deltaCol("model_delta", "Model"),
          deltaCol("coverage_delta", "Coverage"), deltaCol("input_delta", "Inputs")] });
    }
    return h;
  }

  function replayText(r) {
    if (!r) return "";
    if (r.matches === true) return '<p data-replay="match">Replay reproduces the stored attribution exactly.</p>';
    var rp = r.replayed || {};
    if (rp.status === "unavailable") return '<p data-replay="unavailable">Replay not available: ' + esc(rp.reason || "the model no longer runs") + ". The stored attribution is unchanged.</p>";
    return '<p class="ri-error" data-replay="differs">Replay differs from the stored attribution: total ' + esc(signed((r.stored || {}).total_delta)) + " stored, " + esc(signed(rp.total_delta)) + " replayed. Record this before dispositioning.</p>";
  }

  /* ---------- events and evidence ---------- */
  // Said before the attribution: a figure that we restated or put back did not move by itself.
  function publishedAs(list) {
    var by = (list || []).filter(function (e) { return e.published_as; }), h = "";
    var restated = by.filter(function (e) { return e.published_as === "restated"; }), back = by.some(function (e) { return e.published_as === "rolled_back"; });
    if (restated.length > 1) {
      h += '<div data-published-as="restated"><p><strong>Correction.</strong> Published figures were restated ' + restated.length + ' times. These changes are not new observations.</p><ul>' +
        restated.map(function (e) { return "<li>" + esc(when(e.at)) + ": " + (e.revision_reason ? "“" + esc(e.revision_reason) + "”" : "no reason recorded") + "</li>"; }).join("") + "</ul></div>";
    } else if (restated.length) {
      h += '<p data-published-as="restated"><strong>Correction.</strong> A published figure was restated' +
        (restated[0].revision_reason ? ": “" + esc(restated[0].revision_reason) + "”" : ", with no reason recorded") + ". This change is not a new observation.</p>";
    }
    if (back) h += '<p data-published-as="rolled_back"><strong>Rolled back.</strong> An earlier published figure was made current again. This change is not a new observation.</p>';
    return h;
  }
  function events(list) {
    return !(list || []).length ? "" : '<ul data-events>' + list.map(function (e) {
      return '<li data-event="' + esc(e.type) + '">' + esc(when(e.at)) + ": " + esc(EVENT_LABEL[e.type] || e.type) +
        ((e.reasons || []).length ? " (" + esc(e.reasons.join(", ").replace(/_/g, " ")) + ")" : "") + "</li>";
    }).join("") + "</ul>";
  }
  function evidence(d) {
    if (!d) return '<p data-evidence="none">No evidence comparison is recorded for this incident.</p>';
    var rows = [["added", "Added"], ["removed", "Removed"], ["aged_out", "Now out of date"], ["disagreeing", "Sources disagree"], ["changed", "Value changed"]]
      .filter(function (r) { return (d[r[0]] || []).length; });
    if (!rows.length) return '<p data-evidence="same">The same evidence, with the same values, on both sides.</p>';
    return '<dl class="pf-facts" data-evidence="diff">' + rows.map(function (r) {
      return '<div><dt>' + r[1] + '</dt><dd data-evidence-kind="' + r[0] + '">' + esc(d[r[0]].join(", ")) + "</dd></div>";
    }).join("") + "</dl>";
  }

  /* ---------- reports ---------- */
  var REPORT_STATUS = { hash_mismatch: "Does not match its record. Do not rely on it.", deleted: "Deleted by the person who made it.", expired: "No longer kept.", missing: "Not found." };
  var CANNOT = { reports_off: "Reports are not switched on.", retention_not_set: "Reports cannot be saved yet: how long to keep them is not decided.", no_snapshots: "This incident has no published ratings to report on." };
  var FAILED = { deleted: "that report was deleted; try again for a new one", expired: "that report is no longer kept; try again for a new one", attribution_not_reproduced: "the attribution shown here could not be reproduced, so no report was made", input_missing: "a record it needs is gone", report_limit_reached: "you have too many reports; delete one first", stale_version: "someone else changed this incident first; load it again" };
  function reports(r, apiBase) {
    if (!r) return '<p data-reports="unavailable">Reports could not be loaded.</p>';
    var list = r.reports || [];
    var h = !list.length ? '<p data-reports="none">No report has been made from this incident.</p>' : '<ul data-reports="list">' + list.map(function (x) {
      var url = (apiBase || "") + "/api/v1/reports/" + encodeURIComponent(x.report_id) + "/download?format=";
      return '<li data-report="' + esc(x.report_id) + '" data-report-status="' + esc(x.status) + '">' + esc(when(x.attached_at)) + ", by " + (x.yours ? "you" : esc(x.attached_by)) + ". " +
        (x.status !== "verified" ? esc(REPORT_STATUS[x.status] || x.status) : "Checked against its record." + (x.yours ? " Download: " + ["html", "pdf", "csv", "json"].map(function (f) {
          return '<a class="ri-dl" href="' + esc(url + f) + '" download>' + f.toUpperCase() + "</a>"; }).join(" ") : "")) + "</li>";
    }).join("") + "</ul>";
    return h + (r.can_make === "yes" ? '<p><button type="button" class="pf-act" data-make-report>Make a report</button> <span class="ri-note">Records the incident as it stands now. Only you can download it.</span></p>'
      : '<p class="ri-note" data-cannot="' + esc(r.can_make) + '">' + esc(CANNOT[r.can_make] || "No report can be made now.") + "</p>");
  }

  /* ---------- history ---------- */
  function history(hst) {
    if (!hst) return '<p data-history="unavailable">History could not be loaded.</p>';
    var h = '<ol class="ri-history">' + (hst.entries || []).map(function (x) {
      var e = x.entry || {};
      var what = e.refused
        ? '<span class="ri-refused">' + esc((e.action || "action") + " " + (REFUSED[e.refused] || "refused: " + e.refused)) + "</span>"
        : esc(ACTION_LABEL[e.action] || e.action) + (e.before && e.after && e.before.status !== e.after.status ? ": " + esc(STATUS_LABEL[e.before.status] || e.before.status) + " → " + esc(STATUS_LABEL[e.after.status] || e.after.status) : "") +
          (e.code ? ", " + esc(CODE_LABEL[e.code] || e.code) : "") + (e.reason ? " — “" + esc(e.reason) + "”" : "");
      return '<li data-seq="' + esc(x.seq) + '"' + (e.refused ? ' data-refused="' + esc(e.refused) + '"' : "") + "><span class=\"ri-when\">" + esc(when(e.at)) + "</span> " +
        esc(e.actor || "unknown") + (e.role ? " (" + esc(e.role) + ")" : "") + ": " + what + "</li>";
    }).join("") + "</ol>";
    var c = hst.chain || {};
    h += c.ok ? '<p class="ri-note" data-chain="ok">Append-only record: hash chain verified, ' + esc(c.length) + " entries.</p>"
      : '<p class="ri-error" role="alert" data-chain="broken">The history hash chain is broken' + (c.broken_at != null ? " at entry " + esc(c.broken_at) : "") + ". Treat this record as unreliable and escalate.</p>";
    return h;
  }

  /* ---------- action form ---------- */
  function validate(v) {
    var e = {};
    if (v.type === "disposition" && CODES.indexOf(v.code) < 0) e.code = "Choose a disposition code.";
    if ((v.type === "disposition" || v.type === "reopen") && !String(v.reason || "").trim()) e.reason = "Give a reason.";
    if (v.follow_up && !/^\d{4}-\d{2}-\d{2}$/.test(v.follow_up)) e.follow_up = "Use the date picker or YYYY-MM-DD.";
    return e;
  }
  function form(inc, v, errs) {
    v = v || {}; errs = errs || {};
    var st = inc.status;
    if (st === "dispositioned") {
      var d = (inc.dispositions || [])[inc.dispositions.length - 1] || {};
      return '<p data-disposition="' + esc(d.code) + '">Dispositioned as <strong>' + esc(CODE_LABEL[d.code] || d.code) + "</strong> by " + esc(d.actor) + " on " + esc(when(d.at)) +
        (d.reason ? ": “" + esc(d.reason) + "”" : "") + ".</p>" +
        '<form id="ri-form" novalidate data-type="reopen"><input type="hidden" name="type" value="reopen">' + errSummary(errs) +
        field("reason", "Reason to reopen", '<textarea id="ri-reason" name="reason" rows="2"' + aria("reason", errs) + ">" + esc(v.reason || "") + "</textarea>", errs) +
        '<button type="submit" class="pf-act">Reopen incident</button></form>';
    }
    var h = '<form id="ri-form" novalidate data-type="disposition">';
    h += errSummary(errs);
    if (st === "open" || st === "reopened") h += '<p><button type="button" class="pf-act" data-ack>Acknowledge</button> <span class="ri-note">Tells other reviewers you are looking at it. You can disposition without acknowledging.</span></p>';
    h += '<input type="hidden" name="type" value="disposition"><fieldset id="ri-codes" tabindex="-1" class="ri-codes"' + (errs.code ? ' aria-invalid="true" aria-describedby="ri-code-err"' : "") + '><legend>Disposition code</legend>' +
      CODES.map(function (c) { return '<label><input type="radio" name="code" value="' + c + '"' + (v.code === c ? " checked" : "") + "> " + esc(CODE_LABEL[c]) + "</label>"; }).join("") +
      (errs.code ? '<p class="tr-err" id="ri-code-err">' + esc(errs.code) + "</p>" : "") + "</fieldset>";
    h += field("reason", "Reason", '<textarea id="ri-reason" name="reason" rows="3"' + aria("reason", errs) + ">" + esc(v.reason || "") + "</textarea>", errs);
    h += field("follow_up", "Follow-up date (optional)", '<input type="date" id="ri-follow_up" name="follow_up" value="' + esc(v.follow_up || "") + '"' + aria("follow_up", errs) + ">", errs);
    return h + '<button type="submit" class="pf-act">Record disposition</button></form>';
  }
  function aria(k, errs) { return errs[k] ? ' aria-invalid="true" aria-describedby="ri-' + k + '-err"' : ""; }
  function field(k, label, input, errs) {
    return '<div class="tr-field"><label for="ri-' + k + '">' + esc(label) + "</label>" + input + (errs[k] ? '<p class="tr-err" id="ri-' + k + '-err">' + esc(errs[k]) + "</p>" : "") + "</div>";
  }
  function errSummary(errs) {
    var k = Object.keys(errs);
    if (!k.length) return "";
    return '<div class="tr-errsum" id="ri-errsum" tabindex="-1" role="group" aria-labelledby="ri-errsum-h"><p id="ri-errsum-h"><strong>The action was not sent.</strong></p><ul>' +
      k.map(function (x) { return '<li><a href="#' + (x === "code" ? "ri-codes" : "ri-" + x) + '">' + esc(errs[x]) + "</a></li>"; }).join("") + "</ul></div>";
  }

  function header(inc) {
    return '<dl class="pf-facts" data-incident-status="' + esc(inc.status) + '">' +
      '<div><dt>Subject</dt><dd><a href="/research/asset/?id=' + encodeURIComponent(inc.subject) + (inc.opened_at ? "&amp;as_of=" + new Date(inc.opened_at).toISOString().slice(0, 10) : "") + '" data-subject>' + esc(inc.subject) + "</a></dd></div>" +
      "<div><dt>Status</dt><dd><strong>" + esc(STATUS_LABEL[inc.status] || inc.status) + "</strong> (version " + esc(inc.version) + ")</dd></div>" +
      "<div><dt>Kind</dt><dd>" + esc(inc.kind) + (inc.rating_change_asserted ? ", rating changed" : "") + "</dd></div>" +
      "<div><dt>Severity</dt><dd>" + esc(inc.severity) + "</dd></div>" +
      "<div><dt>Opened</dt><dd>" + esc(when(inc.opened_at)) + "</dd></div>" +
      "<div><dt>Events</dt><dd>" + esc((inc.event_ids || []).length) + ", last " + esc(when(inc.last_event_at)) + "</dd></div>" +
      ("assignee" in inc ? '<div><dt>Assigned to</dt><dd data-assignee>' + esc(inc.assignee || "Nobody") + "</dd></div>" : "") + "</dl>" + publishedAs(inc.events) + events(inc.events) +
      ("assignee" in inc && inc.status !== "dispositioned" ? '<p><button type="button" class="pf-act" data-assign="' + (inc.assignee ? "release" : "take") + '">' + (inc.assignee ? "Clear the assignment" : "Assign to me") + "</button></p>" : "");
  }

  root.DefiReviewerIncident = { attribution: attribution, events: events, evidence: evidence, reports: reports, replayText: replayText, history: history, form: form, validate: validate, header: header, CODES: CODES, CODE_LABEL: CODE_LABEL };

  /* ---------------- page ---------------- */
  var doc = root.document;
  var view = doc && doc.getElementById("reviewer-incident");
  var S = root.DefiStatus, A = root.DefiAccess;
  if (!view || !S || !A) return;
  var body = doc.getElementById("ri-body"), banners = doc.getElementById("ri-banners");
  var id = (new URLSearchParams(root.location.search).get("id") || "").match(/^inc_[A-Za-z0-9]{1,64}$/);
  id = id ? id[0] : "";
  var state = { inc: null, hist: null, replay: null, reports: null, reportKey: null };
  function say(m) { S.announce(view, m); }
  function base() { return (root.DEFI_API_BASE || "").replace(/\/$/, "") + "/api/v1/review"; }
  async function call(method, path, bodyObj, headers) {
    try {
      var res = await root.fetch(base() + path, { method: method, credentials: "include",
        headers: Object.assign(bodyObj ? { "content-type": "application/json" } : {}, headers || {}), body: bodyObj ? JSON.stringify(bodyObj) : undefined });
      var j = null;
      try { j = await res.json(); } catch (e) { j = null; }
      return { ok: res.ok, status: res.status, body: j || {} };
    } catch (e) { return { ok: false, status: 0, body: { error: "network" } }; }
  }
  function read(f) {
    var fd = new FormData(f);
    return { type: fd.get("type"), code: fd.get("code") || "", reason: fd.get("reason") || "", follow_up: fd.get("follow_up") || "" };
  }

  function draw(v, errs) {
    var inc = state.inc;
    body.innerHTML = header(inc) +
      '<section aria-labelledby="ri-attr-h" data-section="attribution"><h2 id="ri-attr-h">What changed</h2>' + attribution(inc.attribution, inc.kind) +
      (inc.attribution || !NO_RATING[inc.kind] ? '<p><button type="button" class="pf-act" data-replay-btn>Replay the attribution</button></p>' : "") + '<div id="ri-replay" aria-live="off">' + replayText(state.replay) + "</div></section>" +
      ("evidence_diff" in inc ? '<section aria-labelledby="ri-ev-h" data-section="evidence"><h2 id="ri-ev-h">Evidence before and after</h2>' + evidence(inc.evidence_diff) + "</section>" : "") +
      '<section aria-labelledby="ri-act-h" data-section="action"><h2 id="ri-act-h">Your decision</h2>' + form(inc, v, errs) + "</section>" +
      '<section aria-labelledby="ri-rep-h" data-section="reports"><h2 id="ri-rep-h">Reports</h2>' + reports(state.reports, (root.DEFI_API_BASE || "").replace(/\/$/, "")) + '<div id="ri-rep-msg"></div></section>' +
      '<section aria-labelledby="ri-hist-h" data-section="history"><h2 id="ri-hist-h">History</h2>' + history(state.hist) + "</section>";
    wire();
  }
  function wire() {
    var f = doc.getElementById("ri-form");
    if (f) f.addEventListener("submit", function (ev) { ev.preventDefault(); send(read(f)); });
    var ack = body.querySelector("[data-ack]");
    if (ack) ack.addEventListener("click", function () { send({ type: "acknowledge" }, ack); });
    var as = body.querySelector("[data-assign]");
    if (as) as.addEventListener("click", function () { send({ type: "assign", assignee: as.getAttribute("data-assign") === "take" ? "me" : null }, as); });
    var rb = body.querySelector("[data-replay-btn]");
    if (rb) rb.addEventListener("click", replay);
    var mk = body.querySelector("[data-make-report]");
    if (mk) mk.addEventListener("click", makeReport);
  }

  async function replay() {
    var rb = body.querySelector("[data-replay-btn]");
    rb.setAttribute("aria-busy", "true");
    var r = await call("POST", "/incidents/" + encodeURIComponent(id) + "/attribution/replay");
    rb.removeAttribute("aria-busy");
    var out = doc.getElementById("ri-replay");
    if (!r.ok) { out.innerHTML = '<p data-replay="error">Replay could not run (' + esc(r.status || "no answer") + "). The stored attribution is unchanged.</p>"; say("Replay could not run."); return; }
    state.replay = r.body;
    out.innerHTML = replayText(r.body);
    say(r.body.matches ? "Replay matches the stored attribution." : "Replay differs from the stored attribution.");
  }

  // One key per report wanted: after a lost answer the same click cannot make a second one.
  async function makeReport() {
    var b = body.querySelector("[data-make-report]"), f = doc.getElementById("ri-form"), kept = f ? read(f) : {};
    if (b.getAttribute("aria-busy")) return;
    b.setAttribute("aria-busy", "true");
    say("Making the report.");
    state.reportKey = state.reportKey || "inc-" + root.crypto.randomUUID();
    var r = await call("POST", "/incidents/" + encodeURIComponent(id) + "/reports", { request_key: state.reportKey }, { "if-match": String(state.inc.version) });
    b.removeAttribute("aria-busy");
    if (r.ok && r.body.incident) {
      state.inc = r.body.incident; state.reportKey = null;
      await Promise.all([loadHistory(), loadReports()]);
      draw(kept, {});
      var h = doc.getElementById("ri-rep-h"); h.tabIndex = -1; h.focus();
      say("Report made and attached to this incident.");
      return;
    }
    if (r.status === 410) state.reportKey = null;
    doc.getElementById("ri-rep-msg").innerHTML = '<p class="ri-error" data-report-failed>' + (r.status === 0 ? "No answer: it is not known whether the report was made. Try again; it will not be made twice."
      : "No report was attached: " + esc(FAILED[r.body.error] || CANNOT[r.body.error] || r.body.error || r.status) + ".") + "</p>";
    say(r.status === 0 ? "No answer. Try again." : "No report was attached.");
    b.focus();
  }
  async function loadReports() {
    var r = await call("GET", "/incidents/" + encodeURIComponent(id) + "/reports");
    state.reports = r.ok ? r.body : null;
  }

  async function send(v, focusBack) {
    banners.innerHTML = "";
    var errs = validate(v);
    if (Object.keys(errs).length) { draw(v, errs); doc.getElementById("ri-errsum").focus(); say("Not sent: " + Object.keys(errs).length + " field(s) need attention."); return; }
    var payload = { type: v.type };
    if (v.type === "assign") payload.assignee = v.assignee;
    if (v.code) payload.code = v.code;
    if (v.reason) payload.reason = v.reason.trim();
    if (v.follow_up) payload.follow_up_at = Date.parse(v.follow_up + "T00:00:00Z");
    var r = await call("POST", "/incidents/" + encodeURIComponent(id) + "/actions", payload, { "if-match": String(state.inc.version) });
    if (r.ok && r.body.incident) {
      state.inc = r.body.incident;
      await loadHistory();
      draw({}, {});
      var h = doc.getElementById("ri-act-h"); h.tabIndex = -1; h.focus();
      say((ACTION_LABEL[v.type] || "Done") + ". Incident is now " + (STATUS_LABEL[state.inc.status] || state.inc.status) + ", version " + state.inc.version + ".");
      return;
    }
    var e = r.body.error;
    await loadHistory();
    if (r.status === 409 && e === "stale_version") {
      banners.innerHTML = '<div class="rs-historical" data-banner="stale" role="status"><strong>Someone else changed this incident first</strong> (now version ' + esc(r.body.current_version) +
        "). Your entries are kept below. <button type=\"button\" class=\"pf-act\" data-reload>Load their change</button></div>";
      draw(v, {});
      banners.querySelector("[data-reload]").addEventListener("click", async function () { await load(v); });
      banners.querySelector("[data-reload]").focus();
      say("Not saved: someone else changed this incident. Your entries are kept.");
      return;
    }
    if (r.status === 403 || r.status === 401) {
      banners.innerHTML = A.html(r.status === 401 ? r : { status: 403, body: { error: e } }, { feature: "Reviewing this incident" }) +
        (e === "out_of_scope" ? '<p data-banner="out-of-scope">This subject is outside your review scope. The refusal is recorded in the history.</p>' : "");
      draw(v, {});
      say(e === "out_of_scope" ? "Refused: outside your review scope." : "Sign in to review.");
      return;
    }
    if (r.status === 422) {
      var map = { code_required: { code: "Choose a disposition code." }, reason_required: { reason: "Give a reason." }, invalid_follow_up_at: { follow_up: "The follow-up date was not accepted." } };
      draw(v, map[e] || { reason: "The server refused this action (" + e + ")." });
      doc.getElementById("ri-errsum").focus();
      say("Not saved: the server asked for a change.");
      return;
    }
    banners.innerHTML = '<div class="rs-historical" data-banner="failed" role="status"><strong>Not saved</strong> (' + esc(e === "assigned_to_other" ? "it is assigned to " + r.body.assignee : e || r.status || "no answer") + "). Your entries are kept.</div>";
    draw(v, {});
    say("Not saved. Your entries are kept.");
    if (focusBack) focusBack.focus();
  }

  async function loadHistory() {
    var h = await call("GET", "/history?ref=" + encodeURIComponent("incident:" + id));
    state.hist = h.ok ? h.body : null;
  }

  async function load(keep) {
    if (!id) {
      body.removeAttribute("aria-busy");
      body.innerHTML = S.block("empty", { title: "Incident", detail: "No incident chosen. Open one from your review queue." });
      say("No incident chosen.");
      return;
    }
    S.render(body, "loading", { title: "Incident", view: view });
    var r = await call("GET", "/incidents/" + encodeURIComponent(id));
    banners.innerHTML = "";
    var done = function () { body.removeAttribute("aria-busy"); };
    if (r.status === 401) { done(); body.innerHTML = A.html(r, { feature: "Reviewer tools" }); say("Sign in to review."); return; }
    if ((r.status === 404 && r.body.error === "not_found") || r.status === 403) {
      // Not yours and missing read the same (no existence leak).
      done();
      body.innerHTML = S.block("empty", { title: "Incident not found", detail: "There is no incident with this link that you can review." });
      say("Incident not found.");
      return;
    }
    if (!r.ok || !r.body.incident) {
      done();
      body.innerHTML = S.block("unavailable", { title: "Incident", missing: r.status === 0 || r.status === 404 ? "The review service is not available yet." : "The review service did not answer (" + r.status + ").",
        rely: "Nothing was changed.", action: { label: "Try again", href: root.location.href } });
      say("Review service unavailable.");
      return;
    }
    state.inc = r.body.incident;
    await Promise.all([loadHistory(), loadReports()]);
    draw(keep || {}, {});
    done();
    say("Incident " + (STATUS_LABEL[state.inc.status] || state.inc.status) + ". Rating change " + signed((state.inc.attribution || {}).total_delta) + ".");
  }
  load();
})(typeof window !== "undefined" ? window : globalThis);
