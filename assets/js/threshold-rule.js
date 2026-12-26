/* DeFi Scoring – threshold-rule.js
 *
 * Threshold-rule setup for assets, asset watchlists and portfolios (#227) at
 * /research/alerts/rule/?subject_type=&subject_id=. It renders and validates;
 * evaluation, storage and delivery are the server's (#221 state machine in
 * worker/lib/alert-state.js, PR #298; delivery #228).
 *
 * Contract it calls (#227): GET /api/v1/alerts/metrics?subject_type=,
 * GET/POST /api/v1/alerts/rules, PUT/DELETE /api/v1/alerts/rules/{id},
 * POST /api/v1/alerts/rules/dry-run. Session cookie only.
 *
 * Words it shows come from the #221 contract: condition state armed /
 * breached / cleared; coverage ok / gap / lost ("No data" when coverage is not
 * ok); comparators below / above with hysteresis: for `below` a breach is
 * v < trigger and a clear is v >= clear, so clear must be >= trigger; `above`
 * mirrors it.
 *
 * Only metrics the catalogue returns are offered: there are no disabled-
 * looking options for metrics without a live source.
 */
(function (root) {
  "use strict";
  var SUBJECT = { asset: "Asset", asset_watchlist: "Asset watchlist", portfolio: "Portfolio", wallet: "Wallet" };
  var STATE = { armed: "Armed", breached: "Breached", cleared: "Cleared" };
  var STATE_TONE = { armed: "observed_zero", breached: "conflicting", cleared: "observed_zero" };

  function esc(s) { return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }
  function day(iso) { return iso ? String(iso).slice(0, 16).replace("T", " ") + " UTC" : "not yet"; }
  function fmt(v, m) { return v == null || v === "" ? "—" : v + (m && m.unit ? (m.unit === "%" ? "%" : " " + m.unit) : ""); }

  // Validation against the metric's direction and the #221 hysteresis rule.
  // Returns { ok, errors: { field: message } }.
  function validate(r, m) {
    var e = {};
    if (!m) e.metric = "Choose a metric.";
    else {
      if ((m.comparators || []).indexOf(r.comparator) < 0) e.comparator = "Choose " + (m.comparators || []).join(" or ") + ".";
      var t = r.trigger === "" || r.trigger == null ? NaN : Number(r.trigger);
      var c = r.clear === "" || r.clear == null ? NaN : Number(r.clear);
      if (isNaN(t)) e.trigger = "Enter a trigger level.";
      else if (m.min != null && t < m.min || m.max != null && t > m.max) e.trigger = "Enter a level from " + m.min + " to " + m.max + (m.unit ? " " + m.unit : "") + ".";
      if (isNaN(c)) e.clear = "Enter a clear level.";
      else if (!isNaN(t) && r.comparator === "below" && c < t) e.clear = "For a “below” rule the clear level must be at or above the trigger (" + fmt(t, m) + "), or the rule could never clear.";
      else if (!isNaN(t) && r.comparator === "above" && c > t) e.clear = "For an “above” rule the clear level must be at or below the trigger (" + fmt(t, m) + "), or the rule could never clear.";
      if (r.dwell != null && r.dwell !== "" && (!/^\d+$/.test(String(r.dwell)) || Number(r.dwell) > 288)) e.dwell = "Enter a whole number of checks from 0 to 288.";
    }
    return { ok: !Object.keys(e).length, errors: e };
  }

  // A channel can have no label. The service never says where one leads, so it
  // is then called by its kind, with a number when there are more of that kind.
  function named(channels) {
    var KIND = { email: "Email", telegram: "Telegram", webhook: "Webhook" };
    return channels.map(function (c) {
      var same = channels.filter(function (x) { return !x.label && x.kind === c.kind; }), name = KIND[c.kind] || "Channel";
      return Object.assign({}, c, { label: c.label || (same.length > 1 ? name + " " + (same.indexOf(c) + 1) : name) });
    });
  }

  // The plain-language sentence shown before saving.
  function preview(r, m, subjectName, channels) {
    if (!m || !validate(r, m).ok) return "";
    var dw = Number(r.dwell || 0);
    var ch = (channels || []).filter(function (c) { return (r.channels || []).indexOf(c.id) >= 0; });
    return "Alert me when " + m.label.toLowerCase() + " of " + subjectName + " goes " + r.comparator + " " + fmt(r.trigger, m) +
      (dw ? " for " + dw + " consecutive check" + (dw === 1 ? "" : "s") : "") + ", and again only after it is back " +
      (r.comparator === "below" ? "at or above " : "at or below ") + fmt(r.clear, m) + ". " +
      (r.notify_coverage_loss ? "Also tell me if data for it stops arriving. " : "") +
      (ch.length ? "Send to " + ch.map(function (c) { return c.label; }).join(" and ") + "." : "No channel chosen: the rule will be recorded but nothing will be delivered.");
  }

  // What a rule row shows: condition, coverage, pause.
  function chip(rule) {
    if (rule.status === "paused") return { state: "withheld", text: "Paused" };
    if (rule.coverage && rule.coverage !== "ok") return { state: rule.coverage === "lost" ? "unavailable" : "stale", text: "No data" + (rule.gap_since ? " since " + day(rule.gap_since) : "") + (rule.last_reason ? " (" + rule.last_reason + ")" : "") };
    if (!rule.last_tick_at) return { state: "insufficient", text: "Not evaluated yet" };
    return { state: STATE_TONE[rule.state] || "insufficient", text: STATE[rule.state] || rule.state };
  }

  async function api(method, path, body) {
    try {
      var res = await root.fetch((root.DEFI_API_BASE || "").replace(/\/$/, "") + "/api/v1/alerts" + path, {
        method: method, credentials: "include", headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
      var j = null;
      try { j = await res.json(); } catch (e) { j = null; }
      return { ok: res.ok, status: res.status, body: j || {} };
    } catch (e) { return { ok: false, status: 0, body: { error: "network" } }; }
  }

  // Where the breadcrumb goes back to: the portfolio or asset the alert is set
  // on, not the watchlists (#536). null keeps the page's own parent link.
  function parentCrumb(type, id) {
    if (type === "portfolio" && /^prt_[A-Za-z0-9_-]{1,64}$/.test(id)) return { text: "Portfolio exposure", href: "/research/portfolio/?id=" + encodeURIComponent(id) };
    if (type === "asset" && /^ast_[0-9a-z]{26}$/.test(id)) return { text: "Asset", href: "/research/asset/?id=" + id };
    return null;
  }

  root.DefiThresholdRule = { parentCrumb: parentCrumb, validate: validate, preview: preview, chip: chip, api: api, SUBJECT: SUBJECT };

  /* ---------------- page ---------------- */
  var doc = root.document;
  var view = doc && doc.getElementById("threshold-rule");
  var S = root.DefiStatus, A = root.DefiAccess, SRC = root.DefiResearchSource;
  if (!view || !S || !A) return;
  var body = doc.getElementById("tr-body"), banners = doc.getElementById("tr-banners");
  var q = new URLSearchParams(root.location.search);
  var subject = { type: SUBJECT[q.get("subject_type")] ? q.get("subject_type") : "", id: q.get("subject_id") || "" };
  var up = parentCrumb(subject.type, subject.id), upLink = doc.querySelector('[data-crumb="parent"]');
  if (up && upLink) { upLink.textContent = up.text; upLink.href = up.href; }
  var ctx = { metrics: [], rules: [], channels: [], quota: null, subjectName: subject.id, subjectRating: null };

  function say(m) { S.announce(view, m); }

  function ruleList() {
    var h = '<section aria-labelledby="tr-list-h" data-section="rules"><h2 id="tr-list-h">Your threshold rules</h2><p><a href="/research/alerts/">Alerts these rules raised, and quiet hours</a></p>';
    h += A.quotaLine(ctx.quota, "rules on your plan");
    if (!ctx.rules.length) return h + S.block("empty", { title: "Threshold rules", detail: "No rules yet. Rules you create appear here with their current state." }) + "</section>";
    return h + '<ul class="tr-rules">' + ctx.rules.map(function (r) {
      var c = chip(r);
      return '<li data-rule-id="' + esc(r.id) + '"><strong>' + esc(r.subject_name || r.subject_id) + "</strong> · " + esc(r.metric_label || r.metric) + " " + esc(r.comparator) + " " + esc(fmt(r.trigger, { unit: r.unit })) +
        ", clears at " + esc(fmt(r.clear, { unit: r.unit })) + " " + S.badge(c.state, { text: c.text }) +
        '<span class="rs-sub">Last value ' + esc(fmt(r.last_value, { unit: r.unit })) + " at " + esc(day(r.last_observed_at)) + (r.state_since ? "; " + esc(STATE[r.state] || r.state).toLowerCase() + " since " + esc(day(r.state_since)) : "") + "</span>" +
        ' <button type="button" class="rs-btn rs-btn--small" data-pause="' + esc(r.id) + '" data-paused="' + (r.status === "paused" ? "1" : "0") + '">' + (r.status === "paused" ? "Resume" : "Pause") +
        '<span class="defi-sr-only"> rule on ' + esc(r.subject_name || r.subject_id) + "</span></button>" +
        ' <button type="button" class="rs-btn rs-btn--small rs-btn--ghost" data-delete-rule="' + esc(r.id) + '">Delete<span class="defi-sr-only"> rule on ' + esc(r.subject_name || r.subject_id) + "</span></button><div data-rule-msg></div></li>";
    }).join("") + "</ul></section>";
  }

  function field(id, label, input, err, hint) {
    var ids = (hint ? "tr-" + id + "-hint " : "") + (err ? "tr-" + id + "-err" : "");
    input = input.replace(/ aria-describedby="[^"]*"/, "").replace('id="tr-' + id + '"', 'id="tr-' + id + '"' + (ids.trim() ? ' aria-describedby="' + ids.trim() + '"' : ""));
    return '<div class="tr-field" data-field="' + id + '"><label for="tr-' + id + '">' + label + "</label>" + (hint ? '<span class="rs-sub" id="tr-' + id + '-hint">' + hint + "</span>" : "") + input +
      '<p class="tr-err" id="tr-' + id + '-err"' + (err ? "" : " hidden") + ">" + esc(err || "") + "</p></div>";
  }

  function form(values, errors) {
    values = values || {};
    errors = errors || {};
    var m = ctx.metrics.find(function (x) { return x.key === values.metric; }) || null;
    var verified = ctx.channels.filter(function (c) { return c.verified; });
    var h = '<section aria-labelledby="tr-form-h" data-section="form"><h2 id="tr-form-h">New rule on ' + esc(SUBJECT[subject.type]) + ": " + esc(ctx.subjectName) + "</h2>";
    if (!verified.length) h += '<div class="rs-historical" data-banner="no-channel"><strong>No confirmed channel.</strong> You can save a rule, but nothing will be delivered until you confirm an email or Telegram channel in <a href="/dashboard/alerts.html">alert settings</a>.</div>';
    if (ctx.subjectRating && ctx.subjectRating.value == null) h += '<div class="rs-historical" data-banner="withheld"><strong>This asset is not scored in the latest snapshot.</strong> A rule can be saved; it shows “No data” until a rating is published.</div>';
    var errCount = Object.keys(errors).length;
    h += '<div id="tr-errsum" role="alert"' + (errCount ? "" : " hidden") + ">" + (errCount ? "<p><strong>" + errCount + " field" + (errCount === 1 ? " needs" : "s need") + " attention:</strong></p><ul>" +
      Object.keys(errors).map(function (k) { return '<li><a href="#tr-' + k + '">' + esc(errors[k]) + "</a></li>"; }).join("") + "</ul>" : "") + "</div>";
    h += '<form id="tr-form" novalidate>';
    h += field("metric", "Metric", '<select id="tr-metric" name="metric"' + (errors.metric ? ' aria-invalid="true" aria-describedby="tr-metric-err"' : "") + '><option value="">Choose a metric</option>' +
      ctx.metrics.map(function (x) { return '<option value="' + esc(x.key) + '"' + (x.key === values.metric ? " selected" : "") + ">" + esc(x.label) + (x.unit ? " (" + esc(x.unit) + ")" : "") + "</option>"; }).join("") + "</select>", errors.metric,
      m ? esc(m.description || "") + (m.direction === "higher_is_more_risk" ? " Higher means more risk." : m.direction === "lower_is_more_risk" ? " Lower means more risk." : "") : "");
    if (m) {
      h += '<fieldset class="tr-field" data-field="comparator"><legend>Alert when the value goes</legend>' + m.comparators.map(function (c, i) {
        return '<label><input type="radio" name="comparator" value="' + c + '"' + (i === 0 ? ' id="tr-comparator"' : "") + (values.comparator === c ? " checked" : "") + "> " + c + "</label>";
      }).join(" ") + '<p class="tr-err" id="tr-comparator-err"' + (errors.comparator ? "" : " hidden") + ">" + esc(errors.comparator || "") + "</p></fieldset>";
      var num = function (id, v) { return '<span class="tr-num"><input id="tr-' + id + '" name="' + id + '" inputmode="decimal" value="' + esc(v == null ? "" : v) + '"' +
        (errors[id] ? ' aria-invalid="true" aria-describedby="tr-' + id + '-err"' : "") + ">" + (m.unit ? '<span aria-hidden="true">' + esc(m.unit) + "</span>" : "") + "</span>"; };
      h += field("trigger", "Trigger level" + (m.unit ? " (" + esc(m.unit) + ")" : ""), num("trigger", values.trigger), errors.trigger, m.default_trigger != null ? "Suggested: " + esc(fmt(m.default_trigger, m)) : "");
      h += field("clear", "Clear level" + (m.unit ? " (" + esc(m.unit) + ")" : ""), num("clear", values.clear), errors.clear, "The value must come back past this before the rule can fire again.");
      h += field("dwell", "Consecutive checks before it fires (optional)", '<input id="tr-dwell" name="dwell" inputmode="numeric" value="' + esc(values.dwell || "") + '"' + (errors.dwell ? ' aria-invalid="true" aria-describedby="tr-dwell-err"' : "") + ">", errors.dwell, "0 or empty fires on the first check past the trigger.");
      h += '<fieldset class="tr-field"><legend>Deliver to</legend>' + (ctx.channels.length ? ctx.channels.map(function (c) {
        return '<label><input type="checkbox" name="channels" value="' + esc(c.id) + '"' + ((values.channels || []).indexOf(c.id) >= 0 ? " checked" : "") + (c.verified ? "" : " disabled") + "> " + esc(c.label) + (c.verified ? "" : " (not confirmed)") + "</label>";
      }).join("") : "<p>No channels set up.</p>") + "</fieldset>";
      h += '<div class="tr-field"><label><input type="checkbox" name="notify_coverage_loss" id="tr-coverage"' + (values.notify_coverage_loss !== false ? " checked" : "") + "> Tell me if data for this stops arriving</label></div>";
      var pv = preview(Object.assign({ notify_coverage_loss: values.notify_coverage_loss !== false }, values), m, ctx.subjectName, ctx.channels);
      h += '<p class="tr-preview" data-preview' + (pv ? "" : " hidden") + ">" + esc(pv) + "</p>";
      h += '<p><button type="button" class="rs-btn rs-btn--ghost" data-dry-run>Replay on past data</button> <button type="submit" class="rs-btn">Save rule</button></p><div data-form-msg></div><div id="tr-dry"></div>';
    }
    return h + "</form></section>";
  }

  function setPreview(v) {
    var p = view.querySelector("[data-preview]");
    if (!p) return;
    p.textContent = preview(v, ctx.metrics.find(function (x) { return x.key === v.metric; }), ctx.subjectName, ctx.channels);
    p.hidden = !p.textContent;
  }
  function readForm() {
    var f = doc.getElementById("tr-form");
    if (!f) return {};
    var fd = new FormData(f);
    return { metric: fd.get("metric") || "", comparator: fd.get("comparator") || "", trigger: fd.get("trigger"), clear: fd.get("clear"), dwell: fd.get("dwell"),
      channels: fd.getAll("channels"), notify_coverage_loss: !!fd.get("notify_coverage_loss") };
  }
  function draw(values, errors, focusId) {
    body.innerHTML = form(values, errors) + ruleList();
    if (focusId) { var el = doc.getElementById(focusId); if (el) el.focus(); }
  }
  function payload(v) {
    return { subject_type: subject.type, subject_id: subject.id, metric: v.metric, comparator: v.comparator, trigger: Number(v.trigger), clear: Number(v.clear),
      dwell: v.dwell ? { trigger_ticks: Number(v.dwell) } : null, channels: v.channels, notify_coverage_loss: v.notify_coverage_loss };
  }

  async function load() {
    if (!subject.type || !subject.id) {
      body.removeAttribute("aria-busy");
      body.innerHTML = S.block("empty", { title: "Threshold rule", detail: "No subject chosen. Open an asset or an asset watchlist and choose “Create a threshold alert”.", action: { label: "Your asset watchlists", href: "/research/watchlists/" } });
      return;
    }
    S.render(body, "loading", { title: "Threshold rules", view: view });
    var parts = await Promise.all([api("GET", "/rules"), api("GET", "/metrics?subject_type=" + encodeURIComponent(subject.type))]);
    var rr = parts[0], mr = parts[1];
    body.removeAttribute("aria-busy");
    if (rr.status === 401 || rr.status === 402 || mr.status === 401 || mr.status === 402) {
      var r = rr.status === 401 || mr.status === 401 ? (rr.status === 401 ? rr : mr) : (rr.status === 402 ? rr : mr);
      body.innerHTML = A.html(r, { feature: "Threshold alerts" }) + '<p>The asset pages and their ratings stay open without an account. <a href="/research/">Asset index</a></p>';
      say(A.reason(r) === "sign_in_required" ? "Sign in to create threshold alerts." : "Threshold alerts are not on your plan.");
      return;
    }
    if (!rr.ok || !mr.ok) {
      body.innerHTML = S.block("unavailable", { title: "Threshold rules", missing: rr.status === 0 || rr.status === 404 ? "The alert service for assets is not available yet." : "The alert service did not answer (" + (rr.ok ? mr.status : rr.status) + ").",
        rely: "Existing wallet alerts on the dashboard are not affected.", action: { label: "Try again", href: root.location.href } });
      say("Threshold rules unavailable.");
      return;
    }
    ctx.rules = rr.body.rules || [];
    ctx.channels = named(rr.body.channels || []);
    ctx.quota = rr.body.quota || null;
    ctx.metrics = (mr.body.metrics || []).filter(function (x) { return x.live !== false; });
    if (subject.type === "asset" && SRC) {
      var a = await SRC.asset(subject.id);
      if (a && a.ok) { ctx.subjectName = a.asset.name; ctx.subjectRating = a.snapshot ? a.snapshot.rating : null; }
    }
    banners.innerHTML = "";
    if (!ctx.metrics.length) {
      body.innerHTML = S.block("empty", { title: "Metrics", detail: "No metric for a " + SUBJECT[subject.type].toLowerCase() + " has a live source yet, so no rule can be created on it." }) + ruleList();
      say("No metric available for this subject.");
      return;
    }
    var refusal = A.quotaRefusal(ctx.quota, "alerts.rules", "Threshold alerts");
    if (refusal) {
      body.innerHTML = refusal + ruleList();
      say(A.quota(ctx.quota).state === "exhausted" ? "Rule limit reached." : "Threshold alerts are not included on your plan.");
      return;
    }
    var first = ctx.metrics[0];
    draw({ metric: first.key, comparator: first.comparators[0], trigger: first.default_trigger, clear: first.default_clear, notify_coverage_loss: true });
    say(ctx.rules.length + " rule" + (ctx.rules.length === 1 ? "" : "s") + " loaded; form ready.");
  }

  view.addEventListener("change", function (e) {
    if (!e.target.closest("#tr-form")) return;
    var v = readForm();
    if (e.target.id === "tr-metric") {
      var m = ctx.metrics.find(function (x) { return x.key === v.metric; });
      if (m) { v.comparator = m.comparators[0]; v.trigger = m.default_trigger; v.clear = m.default_clear; }
      draw(v, {}, "tr-metric");
      return;
    }
    setPreview(v);
  });
  view.addEventListener("input", function (e) {
    if (!e.target.closest("#tr-form") || e.target.type === "checkbox") return;
    setPreview(readForm());
  });

  view.addEventListener("submit", async function (e) {
    e.preventDefault();
    var v = readForm(), m = ctx.metrics.find(function (x) { return x.key === v.metric; }), res = validate(v, m);
    if (!res.ok) { draw(v, res.errors, "tr-errsum"); doc.getElementById("tr-errsum").tabIndex = -1; doc.getElementById("tr-errsum").focus(); say("Rule not saved: " + Object.keys(res.errors).length + " field(s) need attention."); return; }
    var r = await api("POST", "/rules", payload(v));
    var msg = view.querySelector("[data-form-msg]");
    if (r.ok) { await load(); var li = view.querySelector("[data-section=rules] li:last-child"); say("Rule saved."); if (li) { li.tabIndex = -1; li.focus(); } return; }
    if (r.status === 400 && r.body.error === "unsupported_metric") msg.innerHTML = '<p class="tr-err" role="alert">That metric is no longer offered for this subject. Choose another.</p>';
    else if (r.status === 403) msg.innerHTML = '<p class="tr-err" role="alert">You cannot create a rule on this subject.</p>';
    else if (r.status === 409) msg.innerHTML = '<p class="tr-err" role="alert">You already have the same rule on this subject.</p>';
    else if (r.status === 401 || r.status === 402 || r.status === 429) msg.innerHTML = A.html(r, { feature: "Threshold alerts" });
    else msg.innerHTML = '<p class="tr-err" role="alert">The rule was not saved. Your entries are kept; try again.</p>';
    say("Rule not saved.");
  });

  view.addEventListener("click", async function (e) {
    var t = e.target.closest("button");
    if (!t) return;
    if (t.hasAttribute("data-dry-run")) {
      var v = readForm(), m = ctx.metrics.find(function (x) { return x.key === v.metric; }), res = validate(v, m), box = doc.getElementById("tr-dry");
      if (!res.ok) { draw(v, res.errors, "tr-errsum"); return; }
      box.innerHTML = '<p class="rs-sub">Replaying…</p>';
      var r = await api("POST", "/rules/dry-run", payload(v));
      if (!r.ok || r.body.available === false) {
        box.innerHTML = S.block("insufficient", { title: "Replay", detail: (r.body && r.body.reason === "insufficient_history") || r.ok ? "Not enough published history for this subject to replay the rule." : "The replay could not run just now.", rely: "You can still save the rule." });
      } else {
        var b = r.body;
        box.innerHTML = '<section data-replay aria-labelledby="tr-replay-h"><h3 id="tr-replay-h">Replay of past data, not a prediction</h3><p>Over ' + esc(b.from.slice(0, 10)) + " to " + esc(b.to.slice(0, 10)) + " (" + esc(b.snapshots) +
          " published snapshots), this rule would have changed state <strong>" + esc(b.changes) + "</strong> time" + (b.changes === 1 ? "" : "s") + ".</p>" +
          (b.events && b.events.length ? "<ul>" + b.events.map(function (x) { return "<li>" + esc(x.at.slice(0, 10)) + ": " + esc(x.type.replace("_", " ")) + " at " + esc(fmt(x.value, m)) + "</li>"; }).join("") + "</ul>" : "") +
          '<p class="rs-sub">Past values do not tell you what will happen next.</p></section>';
      }
      say("Replay finished.");
    } else if (t.hasAttribute("data-pause") || t.hasAttribute("data-delete-rule")) {
      var id = t.getAttribute("data-pause") || t.getAttribute("data-delete-rule"), li = t.closest("li");
      var del = t.hasAttribute("data-delete-rule");
      if (del && t.getAttribute("data-confirm") !== "1") { t.setAttribute("data-confirm", "1"); t.textContent = "Press again to delete"; say("Press again to delete the rule."); return; }
      var rr = del ? await api("DELETE", "/rules/" + encodeURIComponent(id)) : await api("PUT", "/rules/" + encodeURIComponent(id), { status: t.getAttribute("data-paused") === "1" ? "active" : "paused" });
      if (rr.ok) { var keep = readForm(); await load(); if (keep.metric) draw(keep, {}); var b = view.querySelector('[data-rule-id="' + id + '"] [data-pause]') || doc.getElementById("tr-list-h"); if (b) { b.tabIndex = b.tabIndex || -1; b.focus(); } say(del ? "Rule deleted." : "Rule updated."); }
      else { li.querySelector("[data-rule-msg]").innerHTML = '<p class="tr-err" role="alert">Not saved. Try again.</p>'; say("Rule not updated."); }
    }
  });

  load();
})(typeof window !== "undefined" ? window : globalThis);
