/* DeFi Scoring – alert-inbox.js
 *
 * /research/alerts/ (#721, #228, #811): the alerts a customer's threshold
 * rules recorded, with four separate times (figure observed, detected, sent,
 * acknowledged), corrections linked both ways, rules that cannot be checked,
 * and quiet hours. The server decides everything; this file only shows it.
 *
 * Rules (asserted in test/alert-inbox-a11y.cjs):
 *   - "No alerts" is said only when the server answered with none. A rule
 *     without data is listed first, as a check that is interrupted.
 *   - Data that stopped arriving is never shown as "cleared".
 *   - "Sent" is not "received": a delivery that could not be confirmed says so.
 *   - A failed save keeps what was typed.
 */
(function (root) {
  "use strict";
  var doc = root.document, view = doc && doc.getElementById("alert-inbox"), S = root.DefiStatus, A = root.DefiAccess;
  if (!view || !S || !A) return;
  var body = doc.getElementById("ai-body");
  var TITLE = { breached: "Level crossed", cleared: "Back within your level", coverage_lost: "Check interrupted: no data", coverage_restored: "Check resumed", corrected: "Correction" };
  var DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  var FIELD = { unknown_time_zone: "Enter a time zone such as Europe/Berlin.", invalid_time: "Enter a time.", equals_start: "Start and end must differ.", invalid: "Choose at least one day." };
  var st = { events: [], next: null, rules: [], channels: [], prefs: null, busy: false };

  function esc(s) { return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }
  function iso(t) { var d = new Date(t); return isNaN(d) ? null : d.toISOString(); }
  function time(t, none) { var i = t == null ? null : iso(t); return i ? '<time datetime="' + i + '">' + i.slice(0, 16).replace("T", " ") + " UTC</time>" : esc(none); }
  function num(v, unit) { return v == null ? "no figure" : esc(v) + (unit === "%" ? "%" : unit ? " " + esc(unit) : ""); }
  function say(m) { S.announce(view, m); }
  function byId(id) { return doc.getElementById(id); }
  async function api(method, path, data, version) {
    try {
      var h = data ? { "content-type": "application/json" } : {};
      if (version != null) h["if-match"] = String(version);
      var res = await root.fetch((root.DEFI_API_BASE || "").replace(/\/$/, "") + "/api/v1/alerts" + path, { method: method, credentials: "include", headers: h, body: data ? JSON.stringify(data) : undefined });
      var j = null; try { j = await res.json(); } catch (e) { j = null; }
      return { ok: res.ok, status: res.status, body: j || {} };
    } catch (e) { return { ok: false, status: 0, body: { error: "network" } }; }
  }

  /* ---------- one alert ---------- */
  function subject(c) { return c ? c.subject_label || c.subject_id || "an unnamed subject" : "an unnamed subject"; }
  function sentence(e) {
    var c = e.content;
    if (!c) return "The details of this alert were not recorded.";
    var what = (c.metric_label || c.metric) + " of " + subject(c);
    if (e.type === "coverage_lost") return "No usable data for " + what + (e.since != null ? " since " + iso(e.since).slice(0, 16).replace("T", " ") + " UTC" : "") + ". Your rule cannot be checked. This does not mean that the figure is fine.";
    if (e.type === "coverage_restored") return "Data for " + what + " is arriving again: " + num(c.value, c.unit) + ".";
    if (e.type === "corrected") return "An earlier alert gave " + num(e.previous_value, c.unit) + " for " + what + ". The published figure was revised to " + num(c.value, c.unit) + ".";
    if (e.type === "cleared") return what + " is " + num(c.value, c.unit) + ", back within your level of " + num(c.clear, c.unit) + ".";
    return what + " is " + num(c.value, c.unit) + ", " + (c.comparator === "above" ? "above" : "below") + " your level of " + num(c.trigger, c.unit) + ".";
  }
  function sent(e) {
    if (!e.notify) return "Not sent, as your rule asks";
    if (!e.deliveries.length) return "Not sent yet";
    return "<ul>" + e.deliveries.map(function (d) {
      var to = d.channel ? d.channel.label || d.channel.kind || "a removed channel" : "a removed channel";
      return '<li data-delivery="' + esc(d.status) + '">' + esc(d.label) + (d.status === "sent" ? " " + time(d.delivered_at, "at an unknown time") : "") + ", " + esc(to) +
        (d.reason_text && d.status !== "deferred" ? ": " + esc(d.reason_text) : "") + (d.until ? ", until " + time(d.until, "") : "") + "</li>";
    }).join("") + "</ul>";
  }
  function item(e) {
    var c = e.content || {}, name = (TITLE[e.type] || "Alert") + ", " + subject(e.content);
    var fixes = (e.corrected_by || []).map(function (f) { return '<a href="#ev-' + esc(f.id) + '" data-goto="' + esc(f.id) + '">' + esc(f.type === "corrected" ? "corrected" : "cleared by a revision") + "</a> on " + time(f.at, ""); });
    var origin = c.correction && c.correction.corrects_event_id;
    return '<li id="ev-' + esc(e.id) + '" tabindex="-1" data-event="' + esc(e.type) + '"><h3>' + esc(TITLE[e.type] || "Alert") + "</h3><p>" + esc(sentence(e)) + "</p>" +
      (fixes.length ? '<p class="rs-historical" data-corrected>This alert was ' + fixes.join(" and ") + ".</p>" : "") +
      (origin ? '<p data-corrects><a href="#ev-' + esc(origin) + '" data-goto="' + esc(origin) + '">The earlier alert</a> stays in this list unchanged.</p>' : "") +
      (c.coincides_with_model_change ? "<p>The rating model changed at the same time. The change may come from the model.</p>" : "") +
      '<dl class="rs-strip"><div><dt>Figure observed</dt><dd data-t="observed">' + time(c.as_of, "Not recorded") + '</dd></div><div><dt>Detected</dt><dd data-t="detected">' + time(e.at, "Not recorded") +
      '</dd></div><div><dt>Sent</dt><dd data-t="sent">' + sent(e) + '</dd></div><div><dt>Acknowledged</dt><dd data-t="acknowledged">' + time(e.acknowledged_at, "Not yet") + "</dd></div></dl>" +
      (e.acknowledged_at == null ? '<button type="button" class="rs-btn ai-act" data-ack="' + esc(e.id) + '" aria-label="Acknowledge: ' + esc(name) + '">Acknowledge</button>' : "") + "</li>";
  }

  /* ---------- sections ---------- */
  function interrupted() {
    var l = st.rules.filter(function (r) { return !r.legacy && r.status === "active" && r.coverage && r.coverage !== "ok"; });
    return !l.length ? "" : '<section aria-labelledby="ai-gap-h" data-section="interrupted"><h2 id="ai-gap-h">Checks interrupted</h2><p>These rules have no usable data now. They cannot warn you until data returns.</p><ul>' +
      l.map(function (r) { return "<li>" + esc(r.metric_label || r.metric) + " of " + esc(r.subject_name || r.subject_id) + ": no data since " + time(r.gap_since, "an unknown time") + "</li>"; }).join("") + "</ul></section>";
  }
  function list() {
    return '<section aria-labelledby="ai-list-h" data-section="events"><h2 id="ai-list-h">Alerts</h2>' +
      (st.events.length ? '<ul class="ai-list">' + st.events.map(item).join("") + "</ul>" + (st.next ? '<button type="button" class="rs-btn rs-btn--ghost ai-act" id="ai-more">Show older alerts</button>' : "")
        : S.block("empty", { title: "Alerts", detail: st.rules.length ? "Your rules have recorded no alert so far." : "You have no threshold rule yet. Open an asset or an asset watchlist to create one.", action: { label: "Your asset watchlists", href: "/research/watchlists/" } })) + "</section>";
  }
  function quiet() {
    if (!st.prefs) return '<section aria-labelledby="ai-q-h" data-section="quiet"><h2 id="ai-q-h">Quiet hours</h2><p>Your quiet hours could not be loaded. They are still in force as you last saved them.</p></section>';
    var p = st.prefs.prefs || {}, zone = p.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC", own = Object.keys(p.channels || {}).length;
    var field = function (id, label, attrs, value) { return '<div class="rs-field"><label for="' + id + '">' + label + '</label><input id="' + id + '" ' + attrs + ' value="' + esc(value || "") + '"><span class="ai-error" id="' + id + '-e"></span></div>'; };
    return '<section aria-labelledby="ai-q-h" data-section="quiet"><h2 id="ai-q-h">Quiet hours</h2><p id="ai-q-now">' +
      (p.quiet_start ? "Alerts between " + esc(p.quiet_start) + " and " + esc(p.quiet_end) + " (" + esc(p.timezone) + ") are held and sent together afterwards." : "No quiet hours are set. Alerts are sent as they happen.") +
      (own ? " " + own + " channel" + (own === 1 ? " has its" : "s have their") + " own hours, which stay as they are." : "") + '</p><form id="ai-q" novalidate><div class="rs-filters">' +
      field("ai-start", "From", 'type="time"', p.quiet_start) + field("ai-end", "Until", 'type="time"', p.quiet_end) + field("ai-zone", "Time zone", 'type="text" autocomplete="off" spellcheck="false"', zone) +
      '</div><fieldset class="ai-days"><legend>Days on which quiet hours start</legend>' + DAYS.map(function (d, i) { return '<label><input type="checkbox" name="day" value="' + i + '"' + (!p.days || p.days.indexOf(i) >= 0 ? " checked" : "") + "> " + d + "</label>"; }).join("") +
      '<span class="ai-error" id="ai-days-e"></span></fieldset><div class="rs-field"><label for="ai-bypass">Send at once even in quiet hours</label><select id="ai-bypass">' +
      [["", "Nothing"], ["critical", "Critical alerts"], ["warning", "Warnings and critical alerts"]].map(function (o) { return '<option value="' + o[0] + '"' + ((p.bypass_severity || "") === o[0] ? " selected" : "") + ">" + o[1] + "</option>"; }).join("") +
      '</select></div><p><button type="submit" class="rs-btn ai-act">Save quiet hours</button> <button type="button" class="rs-btn rs-btn--ghost ai-act" id="ai-off">Turn quiet hours off</button></p><p id="ai-q-msg" role="status"></p></form></section>';
  }
  function render() {
    body.removeAttribute("aria-busy");
    body.innerHTML = interrupted() + list() + quiet();
    bindEvents(); bindQuiet();
  }
  function redrawList() { var s = body.querySelector('[data-section="events"]'); s.outerHTML = list(); bindEvents(); }
  function bindEvents() {
    body.querySelectorAll("[data-ack]").forEach(function (b) { b.addEventListener("click", function () { ack(b); }); });
    body.querySelectorAll("[data-goto]").forEach(function (a) { a.addEventListener("click", function (ev) { ev.preventDefault(); goTo(a.getAttribute("data-goto")); }); });
    var m = byId("ai-more"); if (m) m.addEventListener("click", older);
  }

  /* ---------- actions ---------- */
  function ended(r) {
    if (r.status !== 401 && r.status !== 402) return false;
    body.innerHTML = A.html(r, { feature: "Alerts" }); say("Your session has ended. Nothing was changed."); return true;
  }
  async function ack(b) {
    if (st.busy) return;
    st.busy = true;
    var id = b.getAttribute("data-ack"), r = await api("POST", "/events/" + encodeURIComponent(id) + "/acknowledge");
    st.busy = false;
    if (ended(r)) return;
    if (!r.ok) { say(r.status === 404 ? "This alert no longer exists." : "Not acknowledged. Try again."); return; }
    st.events.forEach(function (e) { if (e.id === id) e.acknowledged_at = r.body.acknowledged_at; });
    redrawList(); byId("ev-" + id).focus(); say("Acknowledged.");
  }
  async function goTo(id) {
    while (!byId("ev-" + id) && st.next) if (!(await more())) break;
    var el = byId("ev-" + id);
    if (el) { el.scrollIntoView({ block: "center" }); el.focus(); } else say("That alert could not be loaded.");
  }
  async function more() {
    var r = await api("GET", "/events?limit=50&before=" + encodeURIComponent(st.next));
    if (ended(r)) return false;
    if (!r.ok) { say("Older alerts could not be loaded. Try again."); return false; }
    st.events = st.events.concat(r.body.events); st.next = r.body.next_before; redrawList(); return true;
  }
  async function older() { var n = st.events.length; if (await more() && st.events[n]) { byId("ev-" + st.events[n].id).focus(); say(st.events.length - n + " older alerts."); } }

  function bindQuiet() {
    var f = byId("ai-q"); if (!f) return;
    f.addEventListener("submit", function (ev) {
      ev.preventDefault();
      var days = [].slice.call(f.querySelectorAll("[name=day]:checked")).map(function (x) { return Number(x.value); });
      var p = { timezone: byId("ai-zone").value.trim(), quiet_start: byId("ai-start").value, quiet_end: byId("ai-end").value, bypass_severity: byId("ai-bypass").value || null };
      if (!p.quiet_start && !p.quiet_end) { show({ quiet_start: "invalid_time" }); return; }
      if (days.length < 7) p.days = days;
      save(p);
    });
    byId("ai-off").addEventListener("click", function () { save({ timezone: byId("ai-zone").value.trim(), bypass_severity: byId("ai-bypass").value || null }); });
  }
  function show(fields) {
    var map = { quiet_start: "ai-start", quiet_end: "ai-end", timezone: "ai-zone", days: "ai-days" }, first = null;
    Object.keys(map).forEach(function (k) {
      var el = byId(map[k]), out = byId(map[k] + "-e"), msg = fields[k] ? FIELD[fields[k]] || "Check this entry." : "";
      out.textContent = msg;
      if (el) { if (msg) { el.setAttribute("aria-invalid", "true"); el.setAttribute("aria-describedby", map[k] + "-e"); } else { el.removeAttribute("aria-invalid"); el.removeAttribute("aria-describedby"); } }
      if (msg && !first) first = el || body.querySelector("[name=day]");
    });
    if (first) { byId("ai-q-msg").textContent = "Not saved."; first.focus(); }
  }
  async function save(p) {
    if (st.busy) return;
    if (st.prefs.prefs && st.prefs.prefs.channels) p.channels = st.prefs.prefs.channels;   // hours of a single channel are kept
    st.busy = true;
    var r = await api("PUT", "/preferences", p, st.prefs.version);
    st.busy = false;
    if (r.ok) {
      st.prefs = { configured: true, version: r.body.version, prefs: r.body.prefs };
      body.querySelector('[data-section="quiet"]').outerHTML = quiet(); bindQuiet();
      byId("ai-q-msg").textContent = "Saved."; body.querySelector("#ai-q [type=submit]").focus();
      return;
    }
    if (r.status === 422) { show(r.body.fields || {}); if (!body.querySelector("[aria-invalid], #ai-days-e:not(:empty)")) byId("ai-q-msg").textContent = "Not saved. One of your channels has changed. Reload the page."; return; }
    byId("ai-q-msg").textContent = r.status === 409 ? "Not saved: your quiet hours were changed in another window. Reload the page to see them."
      : r.status === 401 ? "Not saved: your session has ended. Sign in again in another window, then save." : r.status === 0 ? "It is not known whether this was saved. Reload the page to check." : "Not saved. Try again.";
  }

  async function load() {
    S.render(body, "loading", { title: "Alerts", view: view });
    var all = await Promise.all([api("GET", "/events?limit=50"), api("GET", "/rules"), api("GET", "/preferences")]), e = all[0], r = all[1];
    if (e.status === 401 || e.status === 402) { body.removeAttribute("aria-busy"); body.innerHTML = A.html(e, { feature: "Alerts" }); say("Sign in to see your alerts."); return; }
    if (!e.ok || !r.ok || !Array.isArray(e.body.events)) {
      body.removeAttribute("aria-busy");
      body.innerHTML = S.block("unavailable", { title: "Alerts", missing: "Your alerts could not be loaded. This does not mean that there are none.", action: { label: "Try again", href: root.location.href } });
      say("Alerts unavailable."); return;
    }
    st.events = e.body.events; st.next = e.body.next_before; st.rules = r.body.rules || []; st.prefs = all[2].ok ? all[2].body : null;
    render();
    say(st.events.length ? st.events.filter(function (x) { return x.acknowledged_at == null; }).length + " alerts not acknowledged." : "No alerts.");
  }
  load();
})(window);
