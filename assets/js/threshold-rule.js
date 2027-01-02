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
  // A rule's own condition takes the colour of the shared labels, not their
  // symbols: those stand for the state of a figure ("0" is an observed zero).
  var STATE_TONE = { armed: "neutral", breached: "warn", cleared: "neutral" };
  // Why the last check had no usable value, in words: the abstention codes of
  // worker/lib/asset-bands.js, the item states and codes of
  // worker/lib/alert-rules-v1.js and the data-status words of
  // worker/lib/alert-state.js. test/threshold-rule.mjs keeps them in step.
  var REASON = {
    override_withholding: "Withheld by a reviewer",
    withheld: "The rating is withheld",
    pending_review: "The rating is waiting for a review",
    partially_assessed: "Only part of the rating could be assessed",
    not_rated: "No rating is published",
    subject_tombstoned: "Merged, migrated or removed, so no longer rated",
    subject_excluded: "Outside what the rating model covers",
    subject_model_mismatch: "The rating model does not cover this kind of asset",
    class_model_not_ready: "No approved rating model for this class yet",
    below_onboarding_threshold: "Below the evidence threshold to be rated",
    required_dimension_insufficient: "A required part of the rating lacks evidence",
    sources_in_conflict: "Sources disagree beyond tolerance",
    input_stale: "A required input is out of date",
    price_feed_stale: "The price feed is stale",
    item_missing: "Not in the latest published ratings",
    dimension_missing: "This part of the rating was not published",
    portfolio_series_not_recorded: "This portfolio has no stored run to read yet",
    holdings_not_read: "Part of the portfolio could not be read",
    stale_prices: "A price in this portfolio is out of date",
    nothing_to_measure: "The portfolio has no value to measure",
    coverage_not_evaluated: "Evidence coverage was not measured",
    watchlist_empty: "The watchlist has no assets",
    no_usable_member: "No asset on the watchlist has a value",
    not_applicable: "No rating applies here",
    stale: "The data is out of date",
    unavailable: "The source did not answer",
    insufficient: "There is not enough evidence",
    unpriced: "No price source answered",
    demo: "Only example data was available",
    conflicting: "Sources disagree beyond tolerance"
  };
  // What each chip means, as its tooltip. These are states of the rule, so the
  // shared vocabulary's sentences, which speak of a rating, would be untrue.
  var MEANS = {
    paused: "A paused rule is not checked.",
    unchecked: "No check has run on this rule yet.",
    armed: "This rule has not fired with its current levels.",
    breached: "This rule fired. It can fire again once the value is back past the clear level.",
    cleared: "The alert condition ended, so this rule can fire again."
  };
  var unnamed = {};
  // Channel kinds, for a channel without a label of its own, and the most
  // channels and checks in a row one rule takes (worker/lib/alert-rules-v1.js).
  var CHANNEL = { email: "Email", telegram: "Telegram", webhook: "Webhook" };
  var MAX_CHANNELS = 3, MAX_CHECKS = 96;

  // The older alerts on a wallet, by the kind the service lists them under.
  var WALLET = { health_factor: "Health factor", price: "Token price", score_change: "Score change", approval_change: "Approval change", liquidation_risk: "Liquidation risk", protocol_event: "Protocol event" };

  function esc(s) { return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }
  // The evaluator keeps its times as milliseconds, other answers give a date in text.
  function day(t) {
    if (typeof t === "number") t = Math.abs(t) <= 8.64e15 ? new Date(t).toISOString() : "";
    return t ? String(t).slice(0, 16).replace("T", " ") + " UTC" : "not yet";
  }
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
      if (r.dwell != null && r.dwell !== "" && (!/^\d+$/.test(String(r.dwell)) || Number(r.dwell) > MAX_CHECKS)) e.dwell = "Enter a whole number of checks from 0 to " + MAX_CHECKS + ".";
      if ((r.channels || []).length > MAX_CHANNELS) e.channels = "Choose at most " + MAX_CHANNELS + " channels.";
    }
    return { ok: !Object.keys(e).length, errors: e };
  }

  // A channel can have no label. It is then called by its kind and by where it
  // leads, which the service gives masked: "Email a…@example.test".
  function channelName(c) {
    var to = String(c.destination_masked || "");
    if (c.kind === "email") to = to.replace("…@", "…\u2060@"); // no line break inside it
    if (c.kind === "webhook") to = to.replace(/^https?:\/\//, "").replace(/\/…$/, "");
    return c.label || (Object.prototype.hasOwnProperty.call(CHANNEL, c.kind) ? CHANNEL[c.kind] + (to ? " " + to : "") : "Unnamed channel");
  }

  // With a number where that is still the same for two of them.
  function nameChannels(channels) {
    return channels.map(function (c) {
      var same = channels.filter(function (x) { return !x.label && channelName(x) === channelName(c); });
      return Object.assign({}, c, { label: channelName(c) + (!c.label && same.length > 1 ? " (" + (same.indexOf(c) + 1) + ")" : "") });
    });
  }

  // The plain-language sentence shown before saving. A rule without a channel
  // gets a warning of its own beside the buttons (delivery()).
  function preview(r, m, subjectName, channels) {
    if (!m || !validate(r, m).ok) return "";
    var dw = Number(r.dwell || 0);
    var ch = (channels || []).filter(function (c) { return (r.channels || []).indexOf(c.id) >= 0; }).map(channelName);
    return "Alert me when " + m.label.toLowerCase() + " of " + subjectName + " goes " + r.comparator + " " + fmt(r.trigger, m) +
      (dw ? " for " + dw + " consecutive check" + (dw === 1 ? "" : "s") : "") + ", and again only after it is back " +
      (r.comparator === "below" ? "at or above " : "at or below ") + fmt(r.clear, m) + "." +
      (r.notify_coverage_loss ? " Also tell me if data for it stops arriving." : "") +
      (ch.length ? " Send to " + (ch.length > 1 ? ch.slice(0, -1).join(", ") + " and " : "") + ch[ch.length - 1] + "." : "");
  }

  // The sentence for a reason code. A code without words still means the check
  // had nothing to compare; the code itself goes to the console only.
  function why(code) {
    if (Object.prototype.hasOwnProperty.call(REASON, code)) return REASON[code];
    if (code && !unnamed[code] && root.console) { unnamed[code] = true; root.console.warn("[threshold-rule] no words for reason:", code); }
    return "The last check found no usable value";
  }

  // What a rule row shows: condition, coverage, pause. Without data, `why` is
  // the reason, said beside the chip.
  function chip(rule) {
    if (rule.status === "paused") return { state: "withheld", text: "Paused", title: MEANS.paused };
    if (rule.coverage && rule.coverage !== "ok") return { state: rule.coverage === "lost" ? "unavailable" : "stale", text: "No data" + (rule.gap_since ? " since " + day(rule.gap_since) : ""), why: why(rule.last_reason) };
    if (!rule.last_tick_at) return { state: "insufficient", text: "Not evaluated yet", title: MEANS.unchecked };
    return { state: STATE_TONE[rule.state] ? rule.state : "insufficient", tone: STATE_TONE[rule.state], text: STATE[rule.state] || rule.state, title: MEANS[rule.state] };
  }
  // The chip and its reason, for every page that lists rules.
  function chipHtml(rule) {
    var c = chip(rule);
    if (c.tone) return '<span class="defi-state-badge defi-state-badge--' + c.tone + '" data-state="' + esc(c.state) + '" title="' + esc(c.title) + '">' + esc(c.text) + "</span>";
    return root.DefiStatus.badge(c.state, { text: c.text, title: c.title || c.why }) + (c.why ? ' <span class="rs-reason" data-why>' + esc(c.why) + "</span>" : "");
  }

  // A wallet alert counts toward the plan's number of rules, so it is listed.
  // Only the wallet alerts page can pause or delete it, and its last check does
  // not come with the list, so the row offers no buttons and claims no state.
  function walletRow(rule) {
    var at = String(rule.subject_id || ""), kind = Object.prototype.hasOwnProperty.call(WALLET, rule.metric_label) ? WALLET[rule.metric_label] : "Alert";
    // Without a direction, a score alert fires on a rise and on a drop.
    if (rule.metric_label === "score_change" && rule.comparator === "down") kind = "Score drop";
    if (rule.metric_label === "score_change" && rule.comparator === "up") kind = "Score rise";
    if (/^0x[0-9a-f]{40}$/i.test(at)) at = at.slice(0, 6) + "…" + at.slice(-4);
    var level = (rule.comparator === "above" || rule.comparator === "below") && rule.trigger != null ? " " + rule.comparator + " " + (rule.metric === "wallet.price" ? "$" : "") + rule.trigger : "";
    return '<li data-wallet-rule="' + esc(rule.id) + '"><strong>Wallet ' + esc(at) + "</strong> · " + esc(kind + level) +
      '<span class="rs-sub">' + (rule.status === "paused" ? "Paused. Resume" : "Pause") + ' or delete it on the <a href="/dashboard/alerts/">wallet alerts page</a>.</span></li>';
  }

  // What a rule would have done on past values. Its firings are counted from the
  // events: `changes` in the answer is how often the value moved. A snapshot
  // without a usable value was not checked, and that is said, so that "would not
  // have fired" never covers a value nobody could read.
  var DID = { breached: "fired", cleared: "cleared", coverage_lost: "data stopped arriving", coverage_restored: "data arriving again" };
  function replay(b, m, checks) {
    var ev = b.events || [], all = Number(b.snapshots) || 0, blind = (b.gaps || []).length, from = String(b.from).slice(0, 10), to = String(b.to).slice(0, 10);
    var n = ev.filter(function (x) { return x.type === "breached"; }).length, did = "would " + (n ? "have fired " + (n === 1 ? "once" : n + " times") : "not have fired");
    var none = blind >= all, text = none
      ? (all === 1 ? "The one published snapshot, of " + from + "," : "None of the " + all + " published snapshots from " + from + " to " + to) + " has " + (all === 1 ? "no" : "a") + " usable value for this metric, so the rule could not be checked."
      : "From " + from + " to " + to + " (" + all + " published snapshot" + (all === 1 ? "" : "s") + "), this rule " + did + "." +
        (blind ? " " + blind + " of the snapshots " + (blind === 1 ? "has" : "have") + " no usable value for this metric, so the rule could not be checked on " + (blind === 1 ? "it." : "them.") : "") +
        (Number(checks) > 0 ? " Each snapshot counts as one check." : "");
    return { said: none ? "Replay finished: there is no past value to check." : "Replay finished: this rule " + did + ".",
      html: '<section data-replay aria-labelledby="tr-replay-h"><h3 id="tr-replay-h">Replay of past data, not a prediction</h3><p>' + esc(text) + "</p>" +
        (ev.length ? "<ul>" + ev.map(function (x) {
          return "<li>" + esc(String(x.at).slice(0, 10) + ": " + (Object.prototype.hasOwnProperty.call(DID, x.type) ? DID[x.type] : "an event this page cannot name") + (x.value == null ? "" : " at " + fmt(x.value, m))) + "</li>";
        }).join("") + "</ul>" : "") + '<p class="rs-sub">Past values do not tell you what will happen next.</p></section>' };
  }

  async function api(method, path, body, service) {
    try {
      var res = await root.fetch((root.DEFI_API_BASE || "").replace(/\/$/, "") + (service || "/api/v1/alerts") + path, {
        method: method, credentials: "include", headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
      var j = null;
      try { j = await res.json(); } catch (e) { j = null; }
      if (!j && res.ok && res.status !== 204) throw new Error("unreadable answer");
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

  root.DefiThresholdRule = { parentCrumb: parentCrumb, validate: validate, preview: preview, channelName: channelName, MAX_CHANNELS: MAX_CHANNELS, MAX_CHECKS: MAX_CHECKS, chip: chip, chipHtml: chipHtml, fmt: fmt, walletRow: walletRow, replay: replay, api: api, SUBJECT: SUBJECT };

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
  // The asset's name is public, so the way back carries it in every state of the page.
  var named = up && subject.type === "asset" && SRC ? SRC.asset(subject.id).then(function (a) {
    if (!a || !a.ok) return null;
    if (upLink) upLink.textContent = a.asset.name;
    return a;
  }, function () { return null; }) : null;
  var ctx = { metrics: [], rules: [], channels: [], quota: null, subjectName: subject.id, subjectRating: null };
  // The two choices that outlive a form without a metric, which does not show them.
  var picked = { channels: [], notify_coverage_loss: true };
  // asked: the reader has been told that this rule reaches nobody. saving: a request is on its way.
  var asked = false, saving = false;

  function say(m) { S.announce(view, m); }

  // A refusal that concerns the account: signed out, the plan, its number of
  // rules, too many requests. The shared sign-in text says that a free account
  // is enough. The Free plan has no alert rules, so this page has its own.
  var FEATURE = "Creating a threshold alert";
  function refused(r) {
    var box = doc.createElement("div"), full = r.body.error === "quota_reached" ? A.quotaRefusal(r.body.quota, "alerts.rules", FEATURE) : "";
    box.innerHTML = full || A.html(r, { feature: FEATURE });
    if (box.querySelector('[data-access-reason="sign_in_required"]')) {
      box.querySelector(".defi-access__text").textContent = "Threshold alerts need an account on a paid plan.";
      box.querySelector(".defi-access__action a").textContent = "Sign in";
      box.querySelector(".defi-access__action").insertAdjacentHTML("beforeend", ' · <a href="/pricing/">Compare plans</a>');
    }
    return box.innerHTML;
  }

  // The stored rules. An answer without a list is no answer: it must not read as "no rules left".
  async function rulesNow() {
    var r = await api("GET", "/rules");
    if (!Array.isArray(r.body.rules)) r.ok = false;
    return r;
  }
  function nameOf(r) { return r.subject_name || (r.subject_id === subject.id && ctx.subjectName) || r.subject_id; }
  // Why a rule reaches nobody, or fewer channels than it was given.
  function lacking(r) {
    var left = r.channels.filter(function (id) { return ctx.channels.some(function (c) { return c.id === id; }); }).length;
    if (!r.channels.length) return "No channel chosen, so no alert is sent.";
    return left === r.channels.length ? "" : left ? "One of its channels was removed." : "Its channel was removed, so no alert is sent.";
  }
  function when(t) { return '<span class="num">' + esc(day(t)) + "</span>"; }
  function ruleList() {
    var h = '<section aria-labelledby="tr-list-h" data-section="rules"><h2 id="tr-list-h">Your threshold rules</h2><p><a href="/research/alerts/">Alerts these rules raised, and quiet hours</a></p>';
    h += A.quotaLine(ctx.quota, "rules on your plan");
    if (!ctx.rules.length) return h + S.block("empty", { title: "Threshold rules", detail: "No rules yet. Rules you create appear here with their current state." }) + "</section>";
    return h + '<ul class="tr-rules">' + ctx.rules.map(function (r) {
      if (r.legacy) return walletRow(r);
      return '<li data-rule-id="' + esc(r.id) + '"><strong>' + esc(nameOf(r)) + "</strong> · " + esc(r.metric_label || r.metric) + " " + esc(r.comparator) + " " + esc(fmt(r.trigger, { unit: r.unit })) +
        ", clears at " + esc(fmt(r.clear, { unit: r.unit })) + " " + chipHtml(r) +
        '<span class="rs-sub">' + (r.last_value == null ? "No value yet" : "Last value " + esc(fmt(r.last_value, { unit: r.unit })) + " at " + when(r.last_observed_at)) + (r.state_since ? "; " + esc(STATE[r.state] || r.state).toLowerCase() + " since " + when(r.state_since) : "") + "</span>" +
        (Array.isArray(r.channels) && lacking(r) ? '<span class="rs-sub" data-silent>' + lacking(r) + "</span>" : "") +
        ' <button type="button" class="rs-btn rs-btn--small rs-btn--ghost" data-pause="' + esc(r.id) + '" data-paused="' + (r.status === "paused" ? "1" : "0") + '">' + (r.status === "paused" ? "Resume" : "Pause") +
        '<span class="defi-sr-only"> rule on ' + esc(nameOf(r)) + "</span></button>" +
        ' <button type="button" class="rs-btn rs-btn--small rs-btn--ghost" data-delete-rule="' + esc(r.id) + '">Delete<span class="defi-sr-only"> rule on ' + esc(nameOf(r)) + "</span></button><div data-rule-msg></div></li>";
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
    if (!verified.length) h += '<div class="rs-historical" data-banner="no-channel"><strong>No confirmed channel.</strong> To be told when this rule fires, confirm an email or Telegram channel in <a href="/dashboard/alerts/">alert settings</a> before you save it. A channel you confirm later is not added to the rule.</div>';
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
      h += '<fieldset class="tr-field" data-field="channels"><legend>Deliver to</legend>' + (verified.length > MAX_CHANNELS ? '<span class="rs-sub">Up to ' + MAX_CHANNELS + " channels.</span>" : "") + (ctx.channels.length ? ctx.channels.map(function (c) {
        return '<label><input type="checkbox" name="channels" value="' + esc(c.id) + '"' + (c === verified[0] ? ' id="tr-channels"' : "") + ((values.channels || []).indexOf(c.id) >= 0 ? " checked" : "") + (c.verified ? "" : " disabled") + "> " + esc(channelName(c)) + (c.verified ? "" : " (not confirmed)") + "</label>";
      }).join("") : "<p>No channels set up.</p>") + '<p class="tr-err" id="tr-channels-err"' + (errors.channels ? "" : " hidden") + ">" + esc(errors.channels || "") + "</p></fieldset>";
      h += '<div class="tr-field"><label><input type="checkbox" name="notify_coverage_loss" id="tr-coverage"' + (values.notify_coverage_loss !== false ? " checked" : "") + "> Tell me if data for this stops arriving</label></div>";
      var pv = preview(Object.assign({ notify_coverage_loss: values.notify_coverage_loss !== false }, values), m, ctx.subjectName, ctx.channels);
      h += '<p class="tr-preview" data-preview' + (pv ? "" : " hidden") + ">" + esc(pv) + "</p>";
      h += '<div class="rs-historical tr-delivery" id="tr-delivery" hidden></div>' +
        '<p class="pf-acts"><button type="button" class="rs-btn rs-btn--ghost" data-dry-run>Replay on past data</button> <button type="submit" class="rs-btn" aria-describedby="tr-delivery">Save rule</button></p><div data-form-msg></div><div id="tr-dry"></div>';
    }
    return h + "</form></section>";
  }

  function setPreview(v) {
    var p = view.querySelector("[data-preview]");
    if (!p) return;
    p.textContent = preview(v, ctx.metrics.find(function (x) { return x.key === v.metric; }), ctx.subjectName, ctx.channels);
    p.hidden = !p.textContent;
  }
  // A rule without a channel is recorded and reaches nobody. That is said
  // beside the buttons, and saving it takes a second press that says so too.
  function delivery(v) {
    var box = doc.getElementById("tr-delivery"), save = view.querySelector('#tr-form [type="submit"]'), none = !(v.channels || []).length;
    if (!box) return;
    asked = asked && none;
    box.hidden = !none;
    box.innerHTML = !none ? "" : asked
      ? "<strong>Not saved yet: no channel chosen.</strong> No alert will be sent to you. " + (ctx.channels.some(function (c) { return c.verified; }) ? "Choose a channel above, or press" : "Press") + " “Save without delivery” to record the rule anyway."
      : "<strong>No channel chosen.</strong> The rule will be recorded, but no alert will be sent to you.";
    save.textContent = asked ? "Save without delivery" : "Save rule";
  }
  function readForm() {
    var f = doc.getElementById("tr-form");
    if (!f) return {};
    var fd = new FormData(f);
    if (doc.getElementById("tr-coverage")) picked = { channels: fd.getAll("channels"), notify_coverage_loss: !!fd.get("notify_coverage_loss") };
    return { metric: fd.get("metric") || "", comparator: fd.get("comparator") || "", trigger: fd.get("trigger"), clear: fd.get("clear"), dwell: fd.get("dwell"),
      channels: picked.channels, notify_coverage_loss: picked.notify_coverage_loss };
  }
  function draw(values, errors, focusId) {
    body.innerHTML = form(values, errors) + ruleList();
    asked = false;
    delivery(values);
    if (focusId) { var el = doc.getElementById(focusId); if (el) el.focus(); }
  }
  function payload(v) {
    return { subject_type: subject.type, subject_id: subject.id, metric: v.metric, comparator: v.comparator, trigger: Number(v.trigger), clear: Number(v.clear),
      dwell: v.dwell ? { trigger_ticks: Number(v.dwell) } : null, channels: v.channels, notify_coverage_loss: v.notify_coverage_loss };
  }

  async function load() {
    if (!subject.type || !subject.id) {
      S.render(body, "loading", { title: "Threshold rules", view: view });
      // An alert starts from a watchlist. Where that service is not there yet
      // (404), its page is no way on.
      var lists = await api("GET", "", null, "/api/v1/watchlists/assets");
      body.removeAttribute("aria-busy");
      body.innerHTML = S.block("empty", { title: "Threshold rule", detail: "Nothing chosen to watch. " + (lists.status === 404 ? "Alerts are created from an asset watchlist, and asset watchlists are not available yet." : "Open one of your asset watchlists and choose “Create a threshold alert” beside an asset."),
        action: lists.status === 404 ? { label: "Open the asset index", href: "/research/" } : { label: "Your asset watchlists", href: "/research/watchlists/" } });
      say("Nothing chosen to watch.");
      return;
    }
    S.render(body, "loading", { title: "Threshold rules", view: view });
    var parts = await Promise.all([rulesNow(), api("GET", "/metrics?subject_type=" + encodeURIComponent(subject.type))]);
    var rr = parts[0], mr = parts[1];
    body.removeAttribute("aria-busy");
    if (rr.status === 401 || rr.status === 402 || mr.status === 401 || mr.status === 402) {
      var r = rr.status === 401 || mr.status === 401 ? (rr.status === 401 ? rr : mr) : (rr.status === 402 ? rr : mr);
      body.innerHTML = refused(r) + '<p>The asset pages and their ratings stay open without an account. <a href="/research/">Asset index</a></p>';
      say({ sign_in_required: "Sign in to create threshold alerts.", tier_required: "Threshold alerts are not on your plan." }[A.reason(r)] || "Threshold alerts are not available right now.");
      return;
    }
    if (!rr.ok || !mr.ok || !Array.isArray(mr.body.metrics)) {
      var missing = (rr.ok ? mr : rr).status === 404;
      body.innerHTML = S.block("unavailable", { title: "Threshold rules", detail: missing ? "The alert service for assets is not available yet." : "The alert service did not answer, so your rules cannot be shown or changed here.",
        rely: "Existing wallet alerts on the dashboard are not affected.", action: missing ? { label: "Back to the asset index", href: "/research/" } : { label: "Try again", href: root.location.href } });
      say("Threshold rules unavailable.");
      return;
    }
    ctx.rules = rr.body.rules || [];
    ctx.channels = nameChannels(rr.body.channels || []);
    ctx.quota = rr.body.quota || null;
    ctx.metrics = (mr.body.metrics || []).filter(function (x) { return x.live !== false; });
    var a = await named;
    if (a) { ctx.subjectName = a.asset.name; ctx.subjectRating = a.snapshot ? a.snapshot.rating : null; }
    banners.innerHTML = "";
    if (!ctx.metrics.length) {
      body.innerHTML = S.block("empty", { title: "Metrics", detail: "No metric for a " + SUBJECT[subject.type].toLowerCase() + " has a live source yet, so no rule can be created on it." }) + ruleList();
      say("No metric available for this subject.");
      return;
    }
    var full = A.quotaRefusal(ctx.quota, "alerts.rules", FEATURE);
    if (full) {
      body.innerHTML = full + (ctx.rules.length ? ruleList() : "");
      say(A.quota(ctx.quota).state === "exhausted" ? "Rule limit reached." : "Threshold alerts are not included on your plan.");
      return;
    }
    // An alert is for being told: every confirmed channel starts chosen, up to the most one rule takes.
    picked = { channels: ctx.channels.filter(function (c) { return c.verified; }).slice(0, MAX_CHANNELS).map(function (c) { return c.id; }), notify_coverage_loss: true };
    var first = ctx.metrics[0];
    draw(Object.assign({ metric: first.key, comparator: first.comparators[0], trigger: first.default_trigger, clear: first.default_clear }, picked));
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
    delivery(v);
  });
  view.addEventListener("input", function (e) {
    if (!e.target.closest("#tr-form") || e.target.type === "checkbox") return;
    setPreview(readForm());
  });

  view.addEventListener("submit", async function (e) {
    e.preventDefault();
    if (saving) return;
    var v = readForm(), m = ctx.metrics.find(function (x) { return x.key === v.metric; }), res = validate(v, m);
    if (!res.ok) {
      var bad = Object.keys(res.errors).length;
      draw(v, res.errors, "tr-errsum"); doc.getElementById("tr-errsum").tabIndex = -1; doc.getElementById("tr-errsum").focus();
      say("Rule not saved: " + bad + (bad === 1 ? " field needs" : " fields need") + " attention.");
      return;
    }
    if (!v.channels.length && !asked) {
      asked = true;
      delivery(v);
      view.querySelector('#tr-form [type="submit"]').focus();
      say(doc.getElementById("tr-delivery").textContent);
      return;
    }
    saving = true;
    var r = await api("POST", "/rules", payload(v)), unsure = false;
    if (!r.ok && (r.status === 0 || r.status >= 500)) {
      // No answer is not a no: the rule may be there, and saving again would add it twice.
      var list = await rulesNow(), known = ctx.rules.map(function (x) { return x.id; });
      var sent = payload(v), same = function (x) {
        return ["subject_type", "subject_id", "metric", "comparator"].every(function (k) { return x[k] === sent[k]; }) && Number(x.trigger) === sent.trigger && Number(x.clear) === sent.clear &&
          (x.channels || []).slice().sort().join() === sent.channels.slice().sort().join();
      };
      var added = list.ok && (list.body.rules || []).filter(function (x) { return known.indexOf(x.id) < 0 && same(x); })[0];
      if (added) r = { ok: true, body: { rule: added } };
      unsure = !list.ok;
    }
    if (r.body.error === "quota_reached") {
      // The places went to rules that the list on this page does not show yet.
      var full = await rulesNow();
      if (full.ok) ctx.rules = full.body.rules;
      ctx.quota = (full.ok && full.body.quota) || r.body.quota || ctx.quota;
      view.querySelector('[data-section="rules"]').outerHTML = ruleList();
    }
    saving = false;
    if (r.ok) {
      await load();
      var id = r.body.rule && r.body.rule.id, rows = view.querySelectorAll("[data-rule-id]");
      var li = [].filter.call(rows, function (x) { return x.getAttribute("data-rule-id") === id; })[0] || rows[rows.length - 1];
      say(v.channels.length ? "Rule saved." : "Rule saved. No alert will be sent, because it has no channel.");
      if (li) { li.tabIndex = -1; li.focus(); }
      else body.insertAdjacentHTML("afterbegin", '<div class="rs-historical" data-banner="saved"><strong>Rule saved.</strong></div>');
      return;
    }
    var msg = view.querySelector("[data-form-msg]");
    if (unsure) {
      msg.innerHTML = '<p class="tr-err" role="alert">The service did not answer, so we cannot tell whether the rule was saved. Your entries are kept. Open this page in another tab and look for the rule in your list before you try again.</p>';
      say("We cannot tell whether the rule was saved.");
      return;
    }
    if (r.status === 400 && r.body.error === "unsupported_metric") msg.innerHTML = '<p class="tr-err" role="alert">That metric is no longer offered for this subject. Choose another.</p>';
    else if (r.status === 403) msg.innerHTML = '<p class="tr-err" role="alert">You cannot create a rule on this subject.</p>';
    else if (r.status === 409) msg.innerHTML = '<p class="tr-err" role="alert">You already have the same rule on this subject.</p>';
    else if (r.status === 401 || r.status === 402 || r.status === 429) msg.innerHTML = '<p class="tr-err" role="alert">The rule was not saved. Your entries are kept while this page stays open.</p>' + refused(r);
    else if (r.status === 422) msg.innerHTML = '<p class="tr-err" role="alert">The rule was not saved: the service did not accept one of your entries. Check the levels, the number of checks and the channels.</p>';
    else msg.innerHTML = '<p class="tr-err" role="alert">The rule was not saved. Your entries are kept; try again.</p>';
    say("Rule not saved.");
  });

  view.addEventListener("click", async function (e) {
    var t = e.target.closest("button");
    if (!t) return;
    // The second click of a double-click is not a second decision.
    if (t.type === "submit" && e.detail > 1) { e.preventDefault(); return; }
    if (t.hasAttribute("data-dry-run")) {
      var v = readForm(), m = ctx.metrics.find(function (x) { return x.key === v.metric; }), res = validate(v, m), box = doc.getElementById("tr-dry");
      if (!res.ok) { draw(v, res.errors, "tr-errsum"); return; }
      box.innerHTML = '<p class="rs-sub">Replaying…</p>';
      var r = await api("POST", "/rules/dry-run", payload(v)), said;
      if (r.status === 401 || r.status === 402 || r.status === 429) {
        box.innerHTML = refused(r);
        said = "The replay did not run. " + box.querySelector(".defi-access__label").textContent + ".";
      } else if (r.status === 403) {
        box.innerHTML = '<p class="tr-err">The service refused this replay, so it did not run. Nothing was saved or sent. If you think this is a mistake, <a href="/dashboard/report-issue/">report it</a>.</p>';
        said = "The replay did not run. The service refused it.";
      } else if (r.status === 400 || r.status === 422) {
        box.innerHTML = '<p class="tr-err">The replay did not run: the service did not accept one of your entries. Check the metric, the levels, the number of checks and the channels.</p>';
        said = "The replay did not run. The service did not accept one of your entries.";
      } else if (!r.ok || typeof r.body.available !== "boolean") {
        box.innerHTML = S.block("unavailable", { title: "Replay", detail: "The replay could not run just now.", rely: "You can still save the rule." });
        said = "The replay did not run.";
      } else if (r.body.available === false) {
        box.innerHTML = S.block("empty", { title: "Replay", detail: "Not enough published history for this subject to replay the rule.", rely: "You can still save the rule." });
        said = "Not enough published history to replay the rule.";
      } else {
        var past = replay(r.body, m, v.dwell);
        box.innerHTML = past.html;
        said = past.said;
      }
      say(said);
    } else if (t.hasAttribute("data-pause") || t.hasAttribute("data-delete-rule")) {
      var del = t.hasAttribute("data-delete-rule"), id = t.getAttribute(del ? "data-delete-rule" : "data-pause"), li = t.closest("li"), path = "/rules/" + encodeURIComponent(id);
      var to = t.getAttribute("data-paused") === "1" ? "active" : "paused", word = del ? "deleted" : to === "paused" ? "paused" : "resumed";
      // The second click of a double-click is not an answer to the question.
      if (t.getAttribute("aria-disabled") === "true" || (del && e.detail > 1 && t.getAttribute("data-confirm") === "1")) return;
      if (del && t.getAttribute("data-confirm") !== "1") { t.setAttribute("data-confirm", "1"); t.textContent = "Press again to delete"; say("Press again to delete the rule."); return; }
      t.setAttribute("aria-disabled", "true");
      var rr = del ? await api("DELETE", path) : await api("PUT", path, { status: to });
      t.removeAttribute("aria-disabled");
      var done = rr.ok, unsure = false, gone = false, silent = rr.status === 0 || rr.status >= 500;
      if (silent || rr.status === 404) {
        // No answer is not a no, and the rule may be gone already: the list tells.
        var now = await rulesNow(), left = (now.body.rules || []).filter(function (x) { return x.id === id; })[0];
        unsure = !now.ok;
        gone = now.ok && !left;
        done = gone ? del : now.ok && !del && left.status === to;
      }
      if (done) {
        var keep = readForm();
        // The list may not load now: the deleted rule is gone from it all the same.
        if (del) { ctx.rules = ctx.rules.filter(function (x) { return x.id !== id; }); }
        await load();
        if (keep.metric) draw(keep, {});
        var b = view.querySelector('[data-rule-id="' + id + '"] [data-pause]') || doc.getElementById("tr-list-h");
        // A heading takes the focus only with the attribute; a button has its place in the tab order and keeps it.
        if (b) { if (b.tabIndex < 0) b.tabIndex = -1; b.focus(); }
        say("Rule " + word + ".");
        return;
      }
      var account = rr.status === 401 || rr.status === 402 || rr.status === 429;
      li.querySelector("[data-rule-msg]").innerHTML = '<p class="tr-err" role="alert">' + (unsure ? "The service did not answer, so we cannot tell whether the rule was " + word + ". Load this page again to see your rules."
        : gone ? "This rule no longer exists. Load this page again to see your rules."
        : silent ? "The rule was not " + word + ". Try again."
        : "The rule was not " + word + (account ? "." : ": the service did not accept the change." + (word === "paused" ? " You can delete it instead." : ""))) + "</p>" + (account ? refused(rr) : "");
      say(unsure ? "We cannot tell whether the rule was " + word + "." : "Rule not " + word + ".");
    }
  });

  // A held Enter key must not run through both steps.
  view.addEventListener("keydown", function (e) { if (e.repeat && e.key !== "Tab" && e.target.closest("[data-delete-rule]")) e.preventDefault(); });

  // "All your threshold alerts" on a portfolio leads to the list, which is not in the page yet when it opens.
  load().then(function () {
    var h = root.location.hash === "#tr-list-h" && doc.getElementById("tr-list-h");
    if (h) { h.tabIndex = -1; h.focus(); }
  });
})(typeof window !== "undefined" ? window : globalThis);
