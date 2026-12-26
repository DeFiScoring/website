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
  var KIND = { rating: "Rating change", coverage: "Data coverage change" };
  var SEVERITY = { info: "Information", warning: "Warning", critical: "Critical" };
  var ROLE = { reviewer: "reviewer" };
  // Why the review service refused an action, as the history tells it.
  var REFUSED = {
    not_authenticated: "refused: not signed in",
    session_invalid: "refused: the sign-in had ended",
    forbidden: "refused: not a reviewer",
    out_of_scope: "refused: outside the reviewer's scope",
    not_found: "refused: not visible to this user",
    unknown_action: "refused: not a review action",
    code_required: "refused: no disposition code",
    reason_required: "refused: no reason given",
    stale_version: "refused: the incident had changed first",
    invalid_transition: "refused: not allowed from that status",
    invalid_follow_up_at: "refused: follow-up date not valid",
    assignee_invalid: "refused: no valid reviewer named",
    no_change: "refused: it was assigned that way already",
    assigned_to_other: "refused: another reviewer holds the incident",
    assign_not_permitted: "refused: a reviewer can only assign themselves",
    assignee_not_eligible: "refused: that person cannot review this subject",
    report_required: "refused: no valid report named",
    report_not_found: "refused: no such report that this reviewer can open",
    report_not_for_incident: "refused: the report is about another incident",
    already_attached: "refused: the report was attached already",
    integrity_check_failed: "refused: the report failed its integrity check"
  };
  var ACTION_LABEL = { acknowledge: "Acknowledged", disposition: "Dispositioned", reopen: "Reopened" };
  // The same actions as things that can fail.
  var ACTION_NAME = { acknowledge: "Acknowledgement", disposition: "Disposition", reopen: "Reopening", assign: "Assignment", attach_report: "Report attachment" };
  // Why a change, or one dimension of it, could not be taken apart (worker/lib/incidents.js).
  var REASON = {
    "before snapshot has no recorded lineage": "the inputs of the snapshot before the change were not recorded",
    "after snapshot has no recorded lineage": "the inputs of the snapshot after the change were not recorded",
    "before lineage does not reproduce the recorded rating": "running the model again on the inputs from before the change does not give the recorded rating",
    "after lineage does not reproduce the recorded rating": "running the model again on the inputs from after the change does not give the recorded rating",
    "dimension missing in one snapshot or re-run": "it is missing from one of the snapshots or from the re-run",
    "incident has no stored snapshots": "no snapshots are stored for this incident"
  };
  // The order decides which part a shared change is counted under, so it is said.
  var METHOD = { "sequential: model, then coverage, then inputs": "The parts are worked out in turn: the model revision first, then coverage, then the input values." };
  // The review service answers in codes and terse notes. Each one it can send
  // has words above (test/reviewer-incident.mjs reads them from the Worker
  // modules); one without words is for the console, never for the reader.
  var unnamed = {};
  function words(map, code) {
    if (Object.prototype.hasOwnProperty.call(map, code)) return map[code];
    if (code && !unnamed[code] && root.console) { unnamed[code] = true; root.console.warn("[reviewer-incident] no words for:", code); }
    return null;
  }
  function count(n, one, many) { return n + " " + (n === 1 ? one : many); }
  function named(key) { var s = String(key == null ? "" : key).replace(/_/g, " "); return s.charAt(0).toUpperCase() + s.slice(1); }
  // ": why." after a sentence that says something could not be worked out.
  function because(reason) {
    if (!reason) return ". No reason was given.";
    // The model's own error follows this one; it belongs in the console.
    var rerun = "recorded model could not be re-run";
    if (String(reason).indexOf(rerun) === 0) { words({}, reason); return ": the recorded model could not be run again."; }
    var w = words(REASON, reason);
    return w ? ": " + w + "." : ". The reason was not recognised.";
  }

  /* ---------- attribution ---------- */
  // Through the shared table (#535): complete lists in the stored order, not sortable.
  function deltaCol(key, label) {
    return { key: key, label: label, className: "pf-num", cell: function (r) { return esc(signed(r[key])); } };
  }
  function table(t) {
    return root.DefiTable.html(Object.assign({ plain: true, complete: true }, t, { caption: { text: t.caption }, region: { className: t.region || "ri-scroll", label: t.label }, tableAttrs: t.status ? { "data-attribution": t.status } : null }));
  }
  function rated(s) { return s && s.rating != null ? s.rating : "not recorded"; }
  function snapshot(s) { return s && s.snapshot_id ? s.snapshot_id + " (model " + (s.model_version || "not recorded") + ")" : "not recorded"; }
  function attribution(a) {
    if (!a) return '<p data-attribution="none">No attribution is stored for this incident.</p>';
    var h = '<p class="ri-change">Rating <strong>' + esc(rated(a.before)) + " → " + esc(rated(a.after)) + "</strong>" + (a.total_delta == null ? "" : " (" + esc(signed(a.total_delta)) + ")") + ". " +
      "Snapshot " + esc(snapshot(a.before)) + " → " + esc(snapshot(a.after)) + ".</p>";
    if (a.status === "unavailable") return h + '<p data-attribution="unavailable">Attribution not available' + esc(because(a.reason)) + "</p>";
    var sum = (a.model_delta || 0) + (a.coverage_delta || 0) + (a.input_delta || 0);
    var adds = sum === a.total_delta;
    h += table({ id: "ri-attr", className: "pf-table ri-attr", label: "Attribution of the change", caption: "What the change is made of", status: a.status,
      rows: [{ part: "model", name: "Model revision", delta: a.model_delta }, { part: "coverage", name: "Coverage", delta: a.coverage_delta }, { part: "inputs", name: "Input values", delta: a.input_delta }],
      foot: [{ part: "total", name: "Total", delta: a.total_delta }],
      rowAttrs: function (r) { return { "data-part": r.part }; },
      columns: [{ key: "name", label: "Cause", rowHeader: true }, deltaCol("delta", "Change")] });
    h += adds ? '<p class="ri-note" data-sum="ok">The three parts add up to the total.</p>'
      : '<p class="ri-error" role="alert" data-sum="mismatch">The parts add up to ' + esc(signed(sum)) + ", not " + esc(signed(a.total_delta)) + ". This attribution is inconsistent; do not rely on it.</p>";
    var method = words(METHOD, a.method);
    if (method) h += '<p class="ri-note" data-method>' + esc(method) + "</p>";
    if (a.status === "partial") h += '<p data-attribution-partial>Partial: some dimensions could not be attributed (listed below).</p>';
    var cc = a.coverage_changes || {};
    if ((cc.lost || []).length || (cc.gained || []).length) {
      h += '<p data-coverage-changes>' + ((cc.lost || []).length ? "Inputs no longer covered: " + esc(cc.lost.join(", ")) + ". " : "") +
        ((cc.gained || []).length ? "Inputs newly covered: " + esc(cc.gained.join(", ")) + "." : "") + "</p>";
    }
    var dims = a.by_dimension || [];
    if (dims.length) {
      // Five columns do not fit on a phone; there each dimension is a card.
      h += table({ id: "ri-dims", className: "pf-table", region: "pf-scroll", label: "Attribution by dimension", caption: "By dimension", rows: dims,
        rowAttrs: function (d) { return { "data-dimension": d.dimension }; },
        span: function (d) { return d.status === "unavailable" ? "Not attributed" + esc(because(d.reason)) : null; },
        columns: [{ key: "dimension", label: "Dimension", rowHeader: true, cell: function (d) { return esc(named(d.dimension)); } }, deltaCol("total_delta", "Total"), deltaCol("model_delta", "Model"),
          deltaCol("coverage_delta", "Coverage"), deltaCol("input_delta", "Inputs")] });
    }
    return h;
  }

  function replayText(r) {
    if (!r) return "";
    if (r.matches === true) return '<p data-replay="match">Replay reproduces the stored attribution exactly.</p>';
    // Without stored snapshots there is no replay at all, and the reason stands on the answer itself.
    var rp = r.replayed || r;
    if (rp.status === "unavailable") return '<p data-replay="unavailable">Replay not available' + esc(because(rp.reason)) + " The stored attribution is unchanged.</p>";
    if (!r.stored && r.replayed) return '<p data-replay="nothing-stored">No attribution is stored, so there is nothing to compare the replay with. It gives a change of ' + esc(signed(rp.total_delta)) + ".</p>";
    if (!r.stored || !r.replayed) return '<p data-replay="unavailable">The replay gave no result that can be shown. The stored attribution is unchanged.</p>';
    return '<p class="ri-error" data-replay="differs">Replay differs from the stored attribution: total ' + esc(signed((r.stored || {}).total_delta)) + " stored, " + esc(signed(rp.total_delta)) + " replayed. Record this before dispositioning.</p>";
  }

  /* ---------- history ---------- */
  // "Open → Acknowledged", or nothing for an action that leaves the status alone.
  function moved(e) {
    if (!e.before || !e.after || e.before.status === e.after.status) return "";
    var L = function (s) { return words(STATUS_LABEL, s) || "status not recognised"; };
    return ": " + L(e.before.status) + " → " + L(e.after.status);
  }
  function did(e) {
    var b = e.before || {}, a = e.after || {}, sup = e.superseded_entry || {};
    if (e.action === "assign") return a.assignee ? (b.assignee ? "Reassigned from " + b.assignee + " to " : "Assigned to ") + a.assignee : "Assignment cleared";
    if (e.action === "attach_report") return "Report " + e.report_id + " attached";
    if (e.action === "replay_attribution") return "Attribution replayed: " + (e.matches === true ? "it matched the stored one" : e.matches === false ? "it did not reproduce the stored one" : "nothing was stored to compare it with");
    // The entry it is about was written before the change turned out to be too late.
    if (e.action === "not_applied") return (words(ACTION_NAME, sup.action) || "An action") + (sup.after_version ? " (version " + sup.after_version + ")" : "") + " did not take effect: another change was saved first";
    return (words(ACTION_LABEL, e.action) || "Action not recognised") + moved(e) + (e.code ? ", " + (words(CODE_LABEL, e.code) || "code not recognised") : "");
  }
  function history(hst) {
    if (!hst) return '<p data-history="unavailable">History could not be loaded.</p>';
    var h = '<ol class="ri-history">' + (hst.entries || []).map(function (x) {
      var e = x.entry || {}, role = e.role && words(ROLE, e.role);
      var what = e.refused
        ? '<span class="ri-refused">' + esc((words(ACTION_NAME, e.action) || "Action") + " " + (words(REFUSED, e.refused) || "refused; the reason was not recognised")) + "</span>"
        : esc(did(e) + (e.reason && e.action !== "not_applied" ? " — “" + e.reason + "”" : ""));
      return '<li data-seq="' + esc(x.seq) + '"' + (e.refused ? ' data-refused="' + esc(e.refused) + '"' : "") + "><span class=\"ri-when\">" + esc(when(e.at)) + "</span> " +
        esc(e.actor || "unknown") + (role ? " (" + esc(role) + ")" : "") + ": " + what + "</li>";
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
      return '<p data-disposition="' + esc(d.code) + '">Dispositioned as <strong>' + esc(words(CODE_LABEL, d.code) || "a code that was not recognised") + "</strong> by " + esc(d.actor) + ' on <span class="num">' + esc(when(d.at)) + "</span>" +
        (d.reason ? ": “" + esc(d.reason) + "”" : "") + ".</p>" +
        '<form id="ri-form" novalidate data-type="reopen"><input type="hidden" name="type" value="reopen">' + errSummary(errs) +
        field("reason", "Reason to reopen", '<textarea id="ri-reason" name="reason" rows="2"' + aria("reason", errs) + ">" + esc(v.reason || "") + "</textarea>", errs) +
        '<button type="submit" class="pf-act">Reopen incident</button></form>';
    }
    var h = '<form id="ri-form" novalidate data-type="disposition">';
    h += errSummary(errs);
    if (st === "open" || st === "reopened") h += '<p class="pf-acts"><button type="button" class="pf-act" data-ack>Acknowledge</button> <span class="ri-note">Tells other reviewers you are looking at it. You can disposition without acknowledging.</span></p>';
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
    return '<div class="tr-errsum" id="ri-errsum" tabindex="-1" role="group" aria-labelledby="ri-errsum-h"><p id="ri-errsum-h"><strong>Nothing was saved.</strong></p><ul>' +
      k.map(function (x) { return '<li><a href="#' + (x === "code" ? "ri-codes" : "ri-" + x) + '">' + esc(errs[x]) + "</a></li>"; }).join("") + "</ul></div>";
  }

  function header(inc) {
    return '<dl class="pf-facts" data-incident-status="' + esc(inc.status) + '">' +
      '<div><dt>Subject</dt><dd><a href="/research/asset/?id=' + encodeURIComponent(inc.subject) + (inc.opened_at ? "&amp;as_of=" + new Date(inc.opened_at).toISOString().slice(0, 10) : "") + '" data-subject>' + esc(inc.subject) + "</a></dd></div>" +
      "<div><dt>Status</dt><dd><strong>" + esc(words(STATUS_LABEL, inc.status) || "Not recognised") + "</strong> (version " + esc(inc.version) + ")</dd></div>" +
      "<div><dt>Kind</dt><dd>" + esc(words(KIND, inc.kind) || "Not recognised") + "</dd></div>" +
      "<div><dt>Severity</dt><dd>" + esc(words(SEVERITY, inc.severity) || "Not recognised") + "</dd></div>" +
      "<div><dt>Opened</dt><dd>" + esc(when(inc.opened_at)) + "</dd></div>" +
      "<div><dt>Events</dt><dd>" + esc((inc.event_ids || []).length) + ", last " + esc(when(inc.last_event_at)) + "</dd></div></dl>";
  }

  // The fields the service refused, in the form's own words.
  var FIELD = {
    code_required: { code: "Choose a disposition code." },
    reason_required: { reason: "Give a reason." },
    invalid_follow_up_at: { follow_up: "The follow-up date was not accepted." }
  };
  function fieldErrors(code) { return words(FIELD, code) || { reason: "The review service did not accept these entries." }; }
  // Why an action was not saved. No answer is not a no: it may have been saved,
  // and sending it again with the version that was open cannot save it twice.
  var NOT_SAVED = {
    unknown_action: "The review service does not know this action.",
    not_found: "You cannot review this incident any more.",
    invalid_transition: "The incident’s status does not allow it any more.",
    audit_write_failed: "It could not be written to the history, so nothing was changed.",
    out_of_scope: "This subject is outside your review scope. The refusal is recorded in the history."
  };
  function unsure(r) { return (r.body || {}).error !== "audit_write_failed" && !(r.status >= 400 && r.status < 500); }
  function notSaved(r) {
    var e = (r.body || {}).error;
    if (unsure(r)) return "<strong>We cannot tell whether this was saved.</strong> The review service gave no clear answer. Load the latest version to see. Your entries are kept.";
    return "<strong>Not saved.</strong> " + esc(words(NOT_SAVED, e) || "The review service did not accept this action.") + " Your entries are kept.";
  }

  root.DefiReviewerIncident = { attribution: attribution, replayText: replayText, history: history, form: form, validate: validate, header: header, fieldErrors: fieldErrors, notSaved: notSaved, CODES: CODES, CODE_LABEL: CODE_LABEL };

  /* ---------------- page ---------------- */
  var doc = root.document;
  var view = doc && doc.getElementById("reviewer-incident");
  var S = root.DefiStatus, A = root.DefiAccess;
  if (!view || !S || !A) return;
  var body = doc.getElementById("ri-body"), banners = doc.getElementById("ri-banners");
  var id = (new URLSearchParams(root.location.search).get("id") || "").match(/^inc_[A-Za-z0-9]{1,64}$/);
  id = id ? id[0] : "";
  var state = { inc: null, hist: null, replay: null };
  function say(m) { S.announce(view, m); }
  // The shared sign-in text says that any free account will do. This page needs a reviewer's.
  function refusal(r) {
    var box = doc.createElement("div");
    box.innerHTML = A.html(r, { feature: "This review" });
    if (A.reason(r) === "sign_in_required") {
      box.querySelector(".defi-access__text").textContent = "Only a signed-in reviewer can open or decide an incident.";
      box.querySelector(".defi-access__action a").textContent = "Sign in";
    }
    return box.innerHTML;
  }
  function base() { return (root.DEFI_API_BASE || "").replace(/\/$/, "") + "/api/v1/review"; }
  async function call(method, path, bodyObj, headers) {
    try {
      var res = await root.fetch(base() + path, { method: method, credentials: "include",
        headers: Object.assign(bodyObj ? { "content-type": "application/json" } : {}, headers || {}), body: bodyObj ? JSON.stringify(bodyObj) : undefined });
      var j = null;
      try { j = await res.json(); } catch (e) { j = null; }
      if (!j && res.ok && res.status !== 204) throw new Error("unreadable answer");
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
      '<section aria-labelledby="ri-attr-h" data-section="attribution"><h2 id="ri-attr-h">What changed</h2>' + attribution(inc.attribution) +
      '<p><button type="button" class="pf-act" data-replay-btn>Replay the attribution</button></p><div id="ri-replay" aria-live="off">' + replayText(state.replay) + "</div></section>" +
      '<section aria-labelledby="ri-act-h" data-section="action"><h2 id="ri-act-h">Your decision</h2>' + form(inc, v, errs) + "</section>" +
      '<section aria-labelledby="ri-hist-h" data-section="history"><h2 id="ri-hist-h">History</h2>' + history(state.hist) + "</section>";
    wire();
  }
  function wire() {
    var f = doc.getElementById("ri-form");
    if (f) f.addEventListener("submit", function (ev) { ev.preventDefault(); send(read(f)); });
    var ack = body.querySelector("[data-ack]");
    if (ack) ack.addEventListener("click", function () { send({ type: "acknowledge" }, read(f)); });
    var rb = body.querySelector("[data-replay-btn]");
    if (rb) rb.addEventListener("click", replay);
  }

  async function replay() {
    var rb = body.querySelector("[data-replay-btn]");
    rb.setAttribute("aria-busy", "true");
    var r = await call("POST", "/incidents/" + encodeURIComponent(id) + "/attribution/replay");
    rb.removeAttribute("aria-busy");
    var out = doc.getElementById("ri-replay");
    if (!r.ok) {
      out.innerHTML = '<p data-replay="error">There is no replay result: ' + (r.status === 401 ? "you are signed out" : r.status === 404 ? "you cannot replay this incident" : "the review service did not answer") + ". The stored attribution is unchanged.</p>";
      say("There is no replay result.");
      return;
    }
    state.replay = r.body;
    out.innerHTML = replayText(r.body);
    say({ match: "Replay matches the stored attribution.", differs: "Replay differs from the stored attribution.", "nothing-stored": "No attribution is stored to compare the replay with." }[out.firstChild.getAttribute("data-replay")] || "Replay not available.");
  }

  // One line above the page, with a way to the latest version when that helps.
  // The form that was sent is drawn again below it with its entries.
  function tell(name, html, kept, spoken) {
    banners.innerHTML = '<div class="rs-historical" data-banner="' + name + '" role="status" tabindex="-1">' + html +
      (name === "out-of-scope" ? "" : ' <button type="button" class="pf-act" data-reload>Load the latest version</button>') + "</div>";
    draw(kept, {});
    var again = banners.querySelector("[data-reload]");
    if (again) again.addEventListener("click", function () { reload(kept, again); });
    (again || banners.firstChild).focus();
    say(spoken);
  }

  var sending = false;
  // `kept` is what the form holds, when something else than the form was sent.
  async function send(v, kept) {
    if (sending) return;
    kept = kept || v;
    banners.innerHTML = "";
    var errs = validate(v);
    if (Object.keys(errs).length) { draw(v, errs); doc.getElementById("ri-errsum").focus(); say("Not sent: " + count(Object.keys(errs).length, "field needs", "fields need") + " attention."); return; }
    var payload = { type: v.type };
    if (v.code) payload.code = v.code;
    if (v.reason) payload.reason = v.reason.trim();
    if (v.follow_up) payload.follow_up_at = Date.parse(v.follow_up + "T00:00:00Z");
    sending = true;
    var r = await call("POST", "/incidents/" + encodeURIComponent(id) + "/actions", payload, { "if-match": String(state.inc.version) });
    var saved = r.ok && r.body.incident;
    if (saved) state.inc = saved;
    await loadHistory();
    sending = false;
    if (saved) {
      draw(kept === v ? {} : kept, {});
      toDecision();
      say((ACTION_LABEL[v.type] || "Done") + ". Incident is now " + (words(STATUS_LABEL, state.inc.status) || "in a status this page does not recognise") + ", version " + state.inc.version + ".");
      return;
    }
    var e = r.body.error;
    if (r.status === 422) {
      draw(kept, fieldErrors(e));
      doc.getElementById("ri-errsum").focus();
      say("Not saved: the entries need a change.");
      return;
    }
    if (r.status === 409 && e === "stale_version") {
      tell("stale", "<strong>This incident has changed since you opened it</strong>" + (r.body.current_version == null ? "" : " (now version " + esc(r.body.current_version) + ")") + ". Your action was not saved. Your entries are kept below.",
        kept, "Not saved: this incident has changed since you opened it. Your entries are kept.");
      return;
    }
    if (r.status === 401 || r.status === 429 || (r.status === 403 && e !== "out_of_scope")) {
      banners.innerHTML = '<div data-banner="refused" tabindex="-1"><p><strong>Not saved.</strong> Your entries are kept while this page stays open.</p>' + refusal(r) + "</div>";
      draw(kept, {});
      banners.firstChild.focus();
      say("Not saved. " + banners.querySelector(".defi-access__label").textContent + ".");
      return;
    }
    tell(e === "out_of_scope" ? "out-of-scope" : "failed", notSaved(r), kept, e === "out_of_scope" ? "Not saved: outside your review scope." :
      unsure(r) ? "We cannot tell whether this was saved. Your entries are kept." : "Not saved. Your entries are kept.");
  }
  function toDecision() { var h = doc.getElementById("ri-act-h"); h.tabIndex = -1; h.focus(); }

  // Reads the incident again without giving up what the reviewer has typed.
  async function reload(kept, btn) {
    btn.setAttribute("aria-busy", "true");
    var r = await call("GET", "/incidents/" + encodeURIComponent(id));
    btn.removeAttribute("aria-busy");
    if (r.status === 403 || r.status === 404) { load(); return; }
    if (!r.ok || !r.body.incident) {
      tell("failed", "<strong>We could not load the latest version.</strong> " + (r.status === 401 ? "You are signed out." : "The review service did not answer.") + " Your entries are kept.", kept, "The latest version could not be loaded. Your entries are kept.");
      return;
    }
    // A replay speaks of the attribution it was compared with.
    if (JSON.stringify(r.body.incident.attribution) !== JSON.stringify(state.inc.attribution)) state.replay = null;
    state.inc = r.body.incident;
    await loadHistory();
    // What was typed for one form means something else in the other one.
    var closed = state.inc.status === "dispositioned", fits = kept.type === (closed ? "reopen" : "disposition"), d = (state.inc.dispositions || []).slice(-1)[0] || {};
    var mine = kept.type === "reopen" ? state.inc.status === "reopened" : closed && d.code === kept.code && d.reason === kept.reason.trim();
    banners.innerHTML = fits || mine ? "" : '<div class="rs-historical" data-banner="other" role="status"><strong>Your entry was not saved.</strong> The incident was changed in the meantime.' + (kept.reason ? " You had written: “" + esc(kept.reason) + "”" : "") + "</div>";
    draw(fits ? kept : {}, {});
    toDecision();
    say((!fits && mine ? "Your decision was saved. " : "") + "Incident is now " + (words(STATUS_LABEL, state.inc.status) || "in a status this page does not recognise") + ", version " + state.inc.version + ".");
  }

  async function loadHistory() {
    var h = await call("GET", "/history?ref=" + encodeURIComponent("incident:" + id));
    state.hist = h.ok && Array.isArray(h.body.entries) && h.body.chain ? h.body : null;
  }

  async function load() {
    var onward = { label: "Back to the asset index", href: "/research/" };
    if (!id) {
      body.removeAttribute("aria-busy");
      body.innerHTML = S.block("empty", { title: "Incident", detail: "No incident chosen. This page opens from a link to one incident.", action: onward });
      say("No incident chosen.");
      return;
    }
    S.render(body, "loading", { title: "Incident", view: view });
    var r = await call("GET", "/incidents/" + encodeURIComponent(id));
    banners.innerHTML = "";
    var done = function () { body.removeAttribute("aria-busy"); };
    if (r.status === 401 || r.status === 429) {
      done();
      body.innerHTML = refusal(r);
      say(r.status === 401 ? "Sign in to review." : "Too many requests. Try again shortly.");
      return;
    }
    if ((r.status === 404 && r.body.error === "not_found") || r.status === 403) {
      // Not yours and missing read the same (no existence leak).
      done();
      body.innerHTML = S.block("empty", { title: "Incident not found", detail: "There is no incident with this link that you can review.", action: onward });
      say("Incident not found.");
      return;
    }
    if (!r.ok || !r.body.incident) {
      done();
      body.innerHTML = S.block("unavailable", { title: "Incident", detail: (r.status === 404 ? "The review service is not available yet." : "The review service did not answer.") + " Nothing was changed.",
        action: r.status === 404 ? onward : { label: "Try again", href: root.location.href } });
      say("Review service unavailable.");
      return;
    }
    state.inc = r.body.incident;
    await loadHistory();
    draw({}, {});
    done();
    var delta = (state.inc.attribution || {}).total_delta;
    say("Incident " + (words(STATUS_LABEL, state.inc.status) || "with a status this page does not recognise") + "." + (delta == null ? " The rating change is not known." : " Rating change " + signed(delta) + "."));
  }
  load();
})(typeof window !== "undefined" ? window : globalThis);
