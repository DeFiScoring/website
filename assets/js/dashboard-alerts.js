/* ---------------------------------------------------------------------------
   Dashboard / Alerts — full CRUD against worker /api/alerts/*
   ---------------------------------------------------------------------------
   Replaces the old localStorage-only skeleton.  Subscribes to DefiAuth so it
   re-renders on sign-in/out and on plan changes.
--------------------------------------------------------------------------- */
(function () {
  "use strict";

  var WORKER = (window.DEFI_RISK_WORKER_URL || "").replace(/\/$/, "");
  var KIND_LABELS = {
    health_factor:    "Health factor",
    score_change:     "Score drop",
    liquidation_risk: "Liquidation risk",
    approval_change:  "Approval change",
    price:            "Price drop",
    protocol_event:   "Protocol event",
  };

  // Delivery statuses as the alert_deliveries CHECK allows them (migrations
  // 0011 and 0040) and what "Recent triggers" shows for each: the same words
  // as userStatusView() in worker/lib/alert-delivery.js (#228). `sent` is the
  // success state; there is no `delivered` status.
  var DELIVERY_VIEW = {
    queued: { tone: "pending", label: "Queued" },
    sending: { tone: "pending", label: "Sending" },
    sent: { tone: "success", label: "Sent" },
    retry_scheduled: { tone: "warning", label: "Retrying" },
    failed: { tone: "error", label: "Failed" },
    deferred: { tone: "pending", label: "Deferred (quiet hours)" },
    deduplicated: { tone: "muted", label: "Duplicate, not resent" },
    suppressed: { tone: "muted", label: "Not sent" },
  };
  var DELIVERY_REASON = {
    quiet_period: "held for your quiet hours", rate_limited: "channel rate limit reached", no_verified_channel: "no confirmed channel",
    webhook_not_in_plan: "webhooks are not part of your plan",
    send_error: "send failed, will retry", max_attempts: "gave up after the last retry",
    outcome_unknown: "it may have arrived; not resent automatically", rejected: "the channel refused it", already_delivered: "already delivered",
    confirmed_delivered: "confirmed by our support team", confirmed_not_delivered: "did not arrive",
    digest: "sent in a digest", digest_overflow: "counted in a digest summary (the digest was capped)", grouped: "sent with related alerts",
    expired: "found too late to send", recipient_removed: "you removed this channel from the rule",
  };
  var TONE_COLOR = { success: "var(--defi-good)", error: "var(--defi-bad)", warning: "var(--defi-warn)", pending: "var(--defi-warn)", muted: "var(--defi-muted, #8a8f98)" };
  function words(s) { return String(s).replace(/[_:]+/g, " ").trim(); }
  // Why an alert was not delivered, from error_message as the scheduled run
  // stores it (worker/handlers/cron.js). It can hold a provider's own answer,
  // so only what is known here is said; renderDeliveries() logs the rest.
  function whyNotDelivered(message) {
    var m = String(message || ""), status = /^http_(\d{3})/.exec(m);
    if (DELIVERY_REASON[m]) return DELIVERY_REASON[m];
    if (status) return "your endpoint answered with status " + status[1];
    if (/^redirect_not_followed/.test(m)) return "your endpoint answered with a redirect";
    if (m === "endpoint_slow") return "your endpoint took too long to answer the alerts before this one";
    if (/^unsafe_(webhook_)?url/.test(m)) return "that endpoint address can't be used";
    if (/^(webhook_secret_missing|missing_secret)/.test(m)) return "this webhook has no signing secret";
    if (/^telegram_send_failed: 40[03]/.test(m)) return "Telegram does not let our bot write to that chat";
    return "the message could not be sent";
  }
  // One row of the list as data: { tone, color, label, reason, summary }.
  // The server words the summary, the same as in the message it sent
  // (worker/lib/alerts.js). Without it only the kind of rule is named,
  // never the raw JSON snapshot or a raw code.
  function deliveryView(d) {
    d = d || {};
    var v = DELIVERY_VIEW[d.status] || { tone: "warning", label: "Unknown status (" + words(d.status || "none") + ")" };
    if (d.reason === "outcome_unknown") v = { tone: "warning", label: "Not confirmed" };
    var p = d.payload || {};
    var summary = String(d.summary || KIND_LABELS[p.kind] || "Alert");
    var reason = DELIVERY_REASON[d.reason] || DELIVERY_REASON[d.error_message] || (d.status === "failed" ? whyNotDelivered(d.error_message) : null);
    return { tone: v.tone, color: TONE_COLOR[v.tone], label: v.label, reason: reason, summary: summary };
  }
  window.DefiAlertDeliveryView = deliveryView;

  function $(s, r) { return (r || document).querySelector(s); }
  function $$(s, r) { return Array.from((r || document).querySelectorAll(s)); }
  function fmtAddr(a) { return a ? a.slice(0, 6) + "…" + a.slice(-4) : ""; }
  function fmtDate(ms) { return ms ? new Date(ms).toLocaleString() : "—"; }
  function escapeHtml(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c];
    });
  }
  function toast(msg, kind, about) { window.DefiToast(msg, kind, about); }
  function capitalise(s) { return s ? s[0].toUpperCase() + s.slice(1) : ""; }
  // An answer can come while the person is already elsewhere on the page, and
  // must not take the focus from there. True when it is still in `part`, or
  // went with what was drawn again.
  function at(part) {
    var a = document.activeElement;
    return !a || a === document.body || (part.nodeType ? part : $(part)).contains(a);
  }

  // Never rejects: no answer at all, or not within half a minute, is __status 0.
  var changes = 0; // requests that may have changed something, once answered
  function api(path, opts) {
    opts = opts || {};
    return fetch(WORKER + path, Object.assign({
      credentials: "include",
      headers: Object.assign({ "content-type": "application/json" }, opts.headers || {}),
      signal: AbortSignal.timeout && AbortSignal.timeout(30000),
    }, opts)).then(function (r) {
      return r.json().then(function (j) { j.__status = r.status; return j; }, function (e) {
        if (!(e instanceof SyntaxError)) throw e; // it broke off
        return { success: false, error: "non_json_response", __status: r.status };
      });
    }).catch(function () { return { success: false, error: "no_answer", __status: 0 }; }).then(function (r) {
      if (opts.method) changes++;
      return r;
    });
  }

  // The lists are read again whenever the session is checked. Of two reads of
  // one list that overlap the newer one answers for both, and a read that a
  // change overtook starts over, so that an old answer never undoes on the page
  // what was just done.
  var reads = {};
  function readList(kind, path) {
    var before = changes, read = reads[kind] = api(path).then(function (r) {
      return reads[kind] !== read ? reads[kind] : changes !== before ? readList(kind, path) : r;
    });
    return read;
  }

  /* ---------- why a change was not made, in words ---------- */

  function whyNot(r, what, done) { return window.DefiToast.whyNot(r, what, done); }
  // What is wrong, beside its field: a text, or a list of texts and elements.
  // Without one the last message goes. `wrong`: the field itself is the problem.
  function sayAt(field, error, what, wrong) {
    error.replaceChildren.apply(error, [].concat(what || []));
    if (what) error.scrollIntoView({ block: "nearest" }); // it can stand below the buttons
    if (wrong) field.setAttribute("aria-invalid", "true");
    else field.removeAttribute("aria-invalid");
  }
  // For a field of the two forms that add something.
  function sayField(field, what) {
    if (what) field.focus();
    sayAt(field, $("#" + field.id + "-error"), what, what);
  }
  // The plan does not allow it: too many already, or not part of the plan.
  // null when that is not the reason.
  function planLimit(r, things, feature, done) {
    var plan = capitalise(r.current_tier);
    if (r.error === "channel_limit_reached" || r.error === "alert_limit_reached") {
      return "Your " + plan + " plan includes " + r.limit + " " + things + " and you have " + r.current + ", so nothing was added. " +
        "Remove " + (r.current > r.limit ? r.current - r.limit + 1 : "one") + " to make room" + (r.current_tier === "pro" ? ", or choose a larger plan." : ".");
    }
    if (r.error !== "upgrade_required") return null;
    return feature + " are part of the " + capitalise(r.required_tier) + " plan. You are on " + plan + ", so " + (done || "nothing was added") + ".";
  }
  // Codes have a limit, and a kind of channel may not be set up on the server.
  // null when neither is the reason.
  function codeLimit(r, done) {
    if (r.error === "too_many_codes") {
      var minutes = Math.max(1, Math.ceil(r.retry_after_s / 60)) || 10;
      return "Too many codes in a short time, so " + done + ". Try again in " + minutes + (minutes === 1 ? " minute." : " minutes.");
    }
    var kind = { email_unavailable: "email", telegram_unavailable: "Telegram messages" }[r.error];
    return kind ? "We can't send " + kind + " at the moment, so " + done + ". Try again later." : null;
  }
  // validateWebhookUrl()'s reasons in worker/lib/webhook.js; any other one is
  // an address that is not complete.
  var WEBHOOK_REASON = {
    url_too_long: "it is longer than 500 characters",
    https_required: "it does not start with https://",
    credentials_not_allowed: "it contains a user name or password",
    port_not_allowed: "it uses a port other than 443",
    ip_literal_not_allowed: "it uses an IP address, not a domain name",
    private_ip_not_allowed: "it points to a private network",
    single_label_host_not_allowed: "it has no public domain name",
    reserved_host_not_allowed: "it has no public domain name",
  };
  // What is wrong with a destination, or null when it is not the problem.
  function badDestination(r) {
    if (r.error === "invalid_email") return "That is not an email address, so nothing was added.";
    if (r.error === "invalid_telegram_chat_id") return "A Telegram chat ID is a whole number, such as 123456789. Nothing was added.";
    if (r.error === "invalid_webhook_url") return "Nothing was added. That webhook URL can't be used: " + (WEBHOOK_REASON[r.reason] || "it is not a complete web address") + ".";
    if (r.error === "invalid_destination") return "Enter where the alerts should go, in 500 characters or fewer. Nothing was added.";
    return null;
  }

  /* ---------- channel form ---------- */

  // Three delivery kinds, three glyphs. Each of these sites used to be a
  // two-way `email ? ✉️ : ✈️`, so a webhook rendered as a Telegram plane.
  var CHANNEL_ICON = { email: "\u2709\uFE0F", telegram: "\u2708\uFE0F", webhook: "\u2693" };
  function channelIcon(kind) { return CHANNEL_ICON[kind] || "\u2022"; }
  var CHANNEL_NAME = { email: "Email", telegram: "Telegram", webhook: "Webhook" };
  function channelName(kind) { return CHANNEL_NAME[kind] || words(kind); }

  function showChannelForm(show) {
    $("#channel-form").style.display = show ? "" : "none";
    $("#channel-new-btn").textContent = show ? "Cancel" : "+ Add channel";
    sayField($("#channel-destination"));
    updateChannelForm();
  }
  // Field shape per channel kind. The worker validates all three server-side
  // (email regex, numeric chat id, and validateWebhookUrl's SSRF guard), so
  // this only has to get the user to a plausible value — it is not the check.
  var CHANNEL_FIELDS = {
    email:    { label: "Email address",     type: "email", placeholder: "you@example.com", hint: "#email-hint" },
    telegram: { label: "Telegram chat ID",  type: "text",  placeholder: "123456789",       hint: "#telegram-hint" },
    webhook:  { label: "Webhook URL",       type: "url",   placeholder: "https://hooks.example.com/defiscoring", hint: "#webhook-hint" },
  };

  function updateChannelForm() {
    var kind = $("#channel-kind").value, open = $("#channel-form").style.display !== "none";
    var spec = CHANNEL_FIELDS[kind] || CHANNEL_FIELDS.email;
    var input = $("#channel-destination");
    $("#channel-destination-label").textContent = spec.label;
    input.type = spec.type;
    input.placeholder = spec.placeholder;
    Object.keys(CHANNEL_FIELDS).forEach(function (k) {
      $(CHANNEL_FIELDS[k].hint).style.display = open && k === kind ? "" : "none";
    });
    $("#email-no-code").textContent = signInEmail ? signInEmail + " needs no code, because you sign in with it." : "";
  }

  // No answer can also mean that something was added and only the answer got
  // lost. Then the list has an item that was not there before and is the `same`
  // as what was sent, and a second try would only add it again. Returns it, or
  // nothing when that is not known.
  async function addedUnheard(list, before, same) {
    var r = before && await readList(list, "/api/alerts/" + list);
    return r && r.success && (r[list] || []).find(function (item) { return !byId(before, String(item.id)) && same(item); });
  }

  // One spelling of a destination, as the server stores it.
  function oneSpelling(kind, text) {
    if (kind === "webhook") { try { return new URL(text).href; } catch (e) { return text; } }
    return kind === "email" ? text.toLowerCase() : text;
  }

  async function submitChannel(ev) {
    ev.preventDefault();
    var kind = $("#channel-kind").value, field = $("#channel-destination");
    var destination = field.value.trim();
    var label = $("#channel-label").value.trim();
    var btn = $("#channel-form button[type=submit]");
    if (btn.getAttribute("aria-disabled")) return; // the last one is still being added
    sayField(field);
    window.DefiToast.hide();
    // The answer comes after the code was sent, which can take some seconds.
    var ready = busy(btn, "Adding…"), before = channels;
    var r = await api("/api/alerts/channels", {
      method: "POST",
      body: JSON.stringify({ kind: kind, destination: destination, label: label || null }),
    });
    var found = !r.__status && await addedUnheard("channels", before, function (c) {
      return c.kind === kind && oneSpelling(kind, c.destination) === oneSpelling(kind, destination);
    });
    if (found) r = { success: true, unheard: true, id: String(found.id), confirmed: !!found.is_verified, code_expires_at: found.code_expires_at };
    var here = at("#channel-form");
    if (!r.success) {
      ready();
      var bad = badDestination(r);
      if (bad) { if (here) sayField(field, bad); else sayAt(field, $("#channel-destination-error"), bad, true); return; }
      if (here) btn.focus();
      var limit = planLimit(r, "delivery channels", kind === "webhook" ? "Webhook channels" : "Alerts") || codeLimit(r, "the channel was not added");
      toast(limit || whyNot(r, "the channel", "added"), limit ? "warn" : "bad");
      return;
    }
    field.value = "";
    $("#channel-label").value = "";
    // The signing secret is returned once and never again: the column holds it
    // but no endpoint reads it back. It gets a panel the user has to dismiss,
    // not a message that disappears on a timer.
    if (r.secret) showWebhookSecret(r.id, destination, r.secret, r.secret_notice);
    if (r.code_sent) justSent[r.id] = "first";
    await renderChannels(!r.already_added && "The new channel was added." + (r.code_expires_at ? " Try again, then enter the code we sent to confirm it." : ""));
    here = here && (at("#channel-form") || at("#channel-new-btn")); // or gone on while the list was read
    ready(); // not before: another Enter would add the channel a second time
    showChannelForm(false);
    // To the code field, or to the button for another code when none was sent.
    var c = byId(channels, r.id), form = c && codeForm(c.id);
    if (here && form) focusCode(form, r.code_expires_at);
    else if (here) (channels ? $("#channel-new-btn") : $("#channels-error").querySelector("a, button")).focus();
    toast(addedText(kind, r), r.unheard && kind === "webhook" ? "warn" : "ok");
    if (form && r.reason) sayCode(form, whyNotSent(r, c));
    if (here && r.secret) focusSecret(r.id); // last: it has to be copied first, and nothing may scroll it away
  }
  // What to say about a channel that is in the list now, and what comes next.
  function addedText(kind, r) {
    var text = channelName(kind) + " channel added";
    if (r.secret) return text + ". Copy its signing secret now, it is shown only once.";
    if (r.unheard && kind === "webhook") return text + ", but its signing secret did not arrive. If you need it, remove the channel and add it again.";
    if (r.already_added) text = "That " + { email: "email address", telegram: "Telegram chat", webhook: "webhook" }[kind] + " is already in the list";
    return text + "." + (
      r.confirmed ? (r.already_added ? " It is confirmed." : " It is confirmed, because you sign in with that address.")
      : !channels || r.reason ? "" // said at the list, or at the code field
      : r.code_expires_at ? " Enter the code we sent to confirm it." : " Send a new code to confirm it.") +
      (r.already_added && kind === "webhook" ? " If you no longer have its signing secret, remove it and add it again." : "");
  }

  // A secret shown once needs somewhere it cannot be missed. Rendered inline
  // above the channel table and dismissed by hand, because a message that
  // times out is not a place to publish a credential the user cannot recover.
  // Each endpoint has its own: another one must not take the place of a secret
  // that was not copied yet.
  function showWebhookSecret(id, endpoint, secret, notice) {
    var box = document.createElement("div");
    box.className = "defi-card defi-secret";
    box.dataset.secretOf = id;
    box.tabIndex = -1;
    box.setAttribute("role", "group");
    box.setAttribute("aria-label", "Signing secret of " + endpoint);
    box.innerHTML =
      '<div class="defi-card__title" style="display:flex;justify-content:space-between;align-items:center;gap:12px">' +
        "<span>Webhook signing secret</span>" +
        '<button type="button" class="defi-btn defi-btn--ghost" data-webhook-secret-dismiss>Done</button>' +
      "</div>" +
      "<code>" + escapeHtml(secret) + "</code>" +
      "<p>For <strong>" + escapeHtml(endpoint) + "</strong>. " +
        escapeHtml(notice || "Copy this now — it is shown once and cannot be retrieved later.") +
      "</p>";
    $("#webhook-secret").prepend(box); // the list below starts with the newest one too
  }
  function secretBox(id) { return $$("[data-secret-of]").find(function (box) { return box.dataset.secretOf === id; }); }
  // With a long address in it the box is higher than a small screen.
  function focusSecret(id) {
    var box = secretBox(id);
    box.focus({ preventScroll: true });
    box.querySelector("code").scrollIntoView({ block: "nearest" });
  }
  // Takes the secret of a channel off the page, or without an id all of them.
  // Removed, not hidden: it should not sit in the DOM after the user says they
  // have it.
  function hideWebhookSecret(id) {
    $$("[data-secret-of]").forEach(function (box) { if (!id || box.dataset.secretOf === id) box.remove(); });
  }

  // A failed load is not an empty list (#1043). Before this, a 401 after the
  // session ended, a 5xx or a network error all rendered "No rules
  // configured yet", which reads as the user's rules having been deleted.
  // Shows the failure in place of the empty state and the table, and says that
  // nothing was changed, or `changed`. Returns true when the load failed.
  function showLoadFailure(kind, r, changed) {
    var host = $("#" + kind + "-error");
    var ok = !!(r && r.success);
    $("#" + kind + "-loading").style.display = "none";
    if (host) host.style.display = ok ? "none" : "";
    if (ok) { if (host) host.innerHTML = ""; return false; }
    $("#" + kind + "-empty").style.display = "none";
    if (kind === "deliveries") $("#deliveries-list").innerHTML = "";
    else {
      $("#" + kind + "-table").style.display = "none";
      $("#" + kind + "-tbody").innerHTML = "";
    }
    var what = { channels: "delivery channels", rules: "alert rules", deliveries: "delivery history" }[kind];
    var expired = r && r.__status === 401;
    host.innerHTML = expired
      ? "Your session has ended, so your " + what + " could not be loaded. Nothing was deleted. " +
        '<a href="/dashboard/settings/">Sign in again</a> to see them.'
      : '<p style="margin:0 0 14px">Your ' + what + " could not be loaded just now. " + (changed || "Nothing was changed.") + "</p>" +
        '<button type="button" class="defi-btn defi-btn--ghost" style="min-height:44px" data-alerts-retry>Try again</button>';
    var retry = host.querySelector("[data-alerts-retry]");
    if (retry) retry.addEventListener("click", async function () {
      if (retry.getAttribute("aria-disabled")) return;
      busy(retry, "Trying again…");
      await renderChannels(kind === "channels" && changed); await renderRules(); await renderDeliveries();
      // This button is gone. Focus moves to the one that took its place, or to
      // the title of the list that is there now.
      var next = host.querySelector("a, button");
      if (at(host)) (next || host.parentNode.querySelector(".defi-card__title [tabindex]")).focus();
      if (next && next.matches("[data-alerts-retry]")) toast("Your " + what + " still could not be loaded. Try again in a few minutes.", "bad");
    });
    return true;
  }

  // The rows on show, for the actions of each one. null: not read, or not
  // readable, which is not the same as none. signInEmail is the address this
  // account signs in with, if that is known.
  var channels = null, rules = null, signInEmail = null;
  // A paid plan that is over. What was set up is kept, and can be seen and
  // removed. Nothing is sent, and nothing can be added or confirmed.
  var ended = false;
  function byId(list, id) { return (list || []).find(function (x) { return String(x.id) === id; }); }
  function without(list, id) { return (list || []).filter(function (x) { return String(x.id) !== id; }); }
  function rowOf(kind, id) { return $$("#" + kind + "s-tbody tr").find(function (tr) { return tr.dataset.id === id; }); }
  // The button that adds a new one, or the title beside it when there is none.
  function adder(kind) {
    var add = $("#" + kind + "-new-btn");
    return ended ? add.parentNode.querySelector("[tabindex]") : add;
  }
  // After a row is gone: the button of the row now in its place, or of the
  // one before it, or the button that adds a new one.
  function focusAfterRemoval(kind, index) {
    if (!at("#" + kind + "s-table")) return;
    var left = $$("[data-" + kind + "-del]");
    (left[Math.min(index, left.length - 1)] || adder(kind)).focus();
  }

  // While a request runs, its button says so and the form takes no second one.
  // Not `disabled`, which would take the focus away. Returns how to end it.
  function busy(button, text) {
    var all = button.form ? $$("button", button.form) : [button], was = button.textContent;
    all.forEach(function (b) { b.setAttribute("aria-disabled", "true"); });
    button.textContent = text;
    return function () {
      all.forEach(function (b) { b.removeAttribute("aria-disabled"); });
      button.textContent = was;
    };
  }

  // Puts the rows of a list in its table. A row that says the same as before
  // keeps its element, and so does one that is asking whether to remove it: the
  // lists are read again whenever the session is checked, and that must not
  // take away a half-typed code, an open question or the focus.
  function showRows(kind, items, html) {
    var body = $("#" + kind + "s-tbody"), ids = items.map(function (item) { return String(item.id); });
    $$("tr", body).forEach(function (tr) { if (ids.indexOf(tr.dataset.id) < 0) tr.remove(); });
    items.forEach(function (item, i) {
      var row = rowOf(kind, String(item.id)), text = html(item);
      if (row && (row.says === text || row.querySelector("[data-remove-yes]"))) return;
      var next = document.createElement("tbody");
      next.innerHTML = text;
      next = next.firstChild;
      next.dataset.id = item.id;
      next.says = text;
      if (!row) { body.insertBefore(next, body.rows[i] || null); return; }
      var focus = row.contains(document.activeElement) && (["data-rule-toggle", "data-rule-del", "data-channel-del"].find(function (name) {
        return document.activeElement.hasAttribute(name);
      }) || "data-channel-status");
      row.replaceWith(next);
      if (focus) next.querySelector("[" + focus + "]").focus();
    });
    $("#" + kind + "s-empty").style.display = items.length ? "none" : "";
    $("#" + kind + "s-table").style.display = items.length ? "" : "none";
  }

  /* ---------- channels ---------- */

  async function renderChannels(changed) { useChannels(await readList("channels", "/api/alerts/channels"), changed); }
  function useChannels(r, changed) {
    var ok = !showLoadFailure("channels", r, changed);
    channels = ok ? r.channels || [] : null;
    signInEmail = ok ? r.sign_in_email || null : null;
    showChannels();
  }

  // Everything that depends on the channels: their list, what the list of rules
  // says about them, and the choice in the rule form when that is open.
  function showChannels() {
    if (channels) {
      showRows("channel", channels, channelRow);
      channels.forEach(function (c) { if (!c.is_verified && !ended) showCodeNote(c); });
      if ($("#rule-form").style.display !== "none") showRuleChannels(channels);
    }
    updateChannelForm();
    showRules();
  }

  function channelRow(c) {
    var off = inPlan(c.kind) ? "" : '<div style="margin-top:4px;font-size:12px;color:var(--defi-warn)">Nothing is sent there, because webhooks are part of the Plus plan.</div>';
    return (
      '<tr role="row">' +
        '<td role="cell" data-label="Type" style="white-space:nowrap"><span aria-hidden="true">' + channelIcon(c.kind) + "</span> " + escapeHtml(channelName(c.kind)) + "</td>" +
        '<td role="cell" data-label="Destination" style="overflow-wrap:anywhere"><code>' + escapeHtml(c.destination) + "</code>" +
        (c.label ? ' <span style="color:var(--defi-text-dim);font-size:12px">· ' + escapeHtml(c.label) + "</span>" : "") + "</td>" +
        '<td role="cell" data-label="Status">' + (c.is_verified
          ? '<span data-channel-status tabindex="-1" style="color:var(--defi-good);white-space:nowrap"><span aria-hidden="true">✓</span> Confirmed</span>'
          : '<span data-channel-status tabindex="-1" style="color:var(--defi-warn)">Not confirmed</span>' + (ended ? "" : codeFormHtml(c))) + off + "</td>" +
        '<td role="cell" data-label="Added" style="color:var(--defi-text-dim);font-size:12px">' + fmtDate(c.created_at) + "</td>" +
        '<td role="cell">' + removeCell("channel", c) + "</td>" +
      "</tr>"
    );
  }

  /* ---------- confirming a channel ----------
     Alerts are sent to confirmed channels only. We send a code to the channel,
     and typing it here shows that messages arrive and can be read
     (worker/lib/channel-code.js). */

  var CODE_MINUTES = 30; // CODE_MS there
  // The channels a code was sent to since this page was opened: "first" for the
  // one that goes out when the channel is added, "again" for a later one.
  var justSent = {};

  function codeForm(id) { return $$("[data-channel-code]").find(function (f) { return f.dataset.channelCode === id; }); }
  function codeFormHtml(c) {
    var id = "channel-code-" + escapeHtml(c.id), to = escapeHtml(c.destination);
    return '<form class="defi-code" novalidate data-channel-code="' + escapeHtml(c.id) + '" aria-label="Confirm ' + to + '">' +
      '<p id="' + id + '-note"></p>' +
      '<label for="' + id + '">Code</label>' +
      '<input class="defi-input" id="' + id + '" inputmode="numeric" autocomplete="one-time-code" aria-describedby="' + id + "-note " + id + '-error">' +
      '<button type="submit" class="defi-btn defi-btn--primary" aria-label="Confirm ' + to + '">Confirm</button>' +
      '<button type="button" class="defi-btn defi-btn--ghost" data-channel-resend aria-label="Send a new code to ' + to + '" aria-describedby="' + id + '-error">Send a new code</button>' +
      '<p id="' + id + '-error" role="alert"></p>' +
    "</form>";
  }

  // The destination in short, for a sentence: its own row shows all of it.
  function placeName(c) {
    if (c.kind === "telegram") return "Telegram chat " + c.destination;
    if (c.kind === "webhook") { try { return new URL(c.destination).hostname; } catch (e) { return "your endpoint"; } }
    var at = c.destination.lastIndexOf("@");
    // The word joiner (2060) keeps a line from ending between the dots and the @.
    return at > 1 ? Array.from(c.destination)[0] + "…\u2060" + c.destination.slice(at) : c.destination;
  }
  // The destination in the rule form and in the list of triggers. An endpoint
  // with a key in its path can be hundreds of characters long, and its own row
  // shows all of them.
  function shortPlace(c) {
    var to = c.destination;
    return to.length > 60 ? to.slice(0, 40) + "…" + to.slice(-10) : to;
  }
  // Where the code went and how long it is valid, or how to get one.
  function showCodeNote(c) {
    var form = codeForm(String(c.id));
    if (!form) return; // its row still asks whether to remove it, from before a plan came back
    var text = "To confirm this channel, send a new code and enter it here.";
    if (c.code_expires_at) {
      var by = new Date(c.code_expires_at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
      var again = justSent[c.id] === "again", a = again ? "a new" : "an";
      text = (c.kind === "webhook" ? "We sent a test event with " + a + " 8-digit code to " : "We sent " + a + " 8-digit code to ") + placeName(c) + ". " +
        (c.kind === "webhook" ? "Enter the code here " : "Enter it here ") + (justSent[c.id] ? "within " + CODE_MINUTES + " minutes, " : "") + "by " + by.replace(/\.$/, "") + "." + // "3:00 p.m." has its own
        (again ? " Older codes no longer work." : "");
    }
    var note = form.querySelector("p");
    if (note.textContent !== text) note.textContent = text;
  }

  // What went wrong, at the code field. `wrong`: the code itself is the problem.
  function sayCode(form, what, wrong) { sayAt(form.querySelector("input"), form.querySelector("[role=alert]"), what, wrong); }
  // The same for a refusal that is not about the code. One that says to sign in
  // again is no longer true once that is done (applyAuthState).
  function sayRefused(form, r, what) { sayCode(form, what); form.waitsForSignIn = r.__status === 401; }
  // A new request: what was said about the last one goes, here and in the box.
  function startOver(form) { sayCode(form); window.DefiToast.hide(); }
  function focusCode(form, onField) {
    var at = form.querySelector(onField ? "input" : "[data-channel-resend]");
    at.focus();
    if (onField) at.select();
  }
  // Digits only, so that a code can be pasted with spaces or dashes in it.
  function tidyCode(field) {
    var digits = field.value.replace(/\D/g, "").slice(0, 8);
    if (field.value !== digits) field.value = digits;
    sayCode(field.form);
  }

  // Why the code did not arrive, and what to do about it. No code is valid then.
  function whyNotSent(r, c) {
    var again = " Then send a new code.";
    if (r.reason === "telegram_start_required") {
      var group = c.destination[0] === "-", bot = "our bot";
      if (r.bot) {
        bot = document.createElement("a");
        bot.href = "https://t.me/" + encodeURIComponent(r.bot);
        bot.target = "_blank";
        bot.rel = "noopener";
        bot.textContent = "@" + r.bot;
      }
      return ["Telegram does not let us write to this " + (group ? "group yet. Add " : "chat yet. Open "), bot,
        (group ? " to the group." : " in Telegram and press Start.") + again + " If that does not help, check the chat ID."];
    }
    if (r.reason === "webhook_refused") return "Your endpoint answered with status " + r.endpoint_status + ". It has to answer with 200 to 299. If it checks signatures, give it the signing secret first." + again +
      (secretBox(String(c.id)) ? "" : " If you no longer have the secret, remove this channel and add it again.");
    if (r.reason === "webhook_redirect") return "Your endpoint answered with a redirect, and we do not follow those. Turn the redirect off and send a new code, or remove this channel and add the final address.";
    if (r.reason === "webhook_timeout") return "Your endpoint did not answer within 5 seconds, so that code does not count. Check the endpoint." + again;
    if (r.reason === "webhook_unreachable") return "We could not reach your endpoint. Check that it is online and has a valid certificate." + again;
    return "The code could not be sent to " + placeName(c) + ". Send a new code in a few minutes. If the " +
      (c.kind === "telegram" ? "chat ID" : "address") + " is wrong, remove this channel and add it again.";
  }

  function channelConfirmed(id) {
    var c = byId(channels, id);
    if (!c) return;
    c.is_verified = 1;
    c.code_expires_at = null;
    if (asking && asking.kind === "channel" && asking.id === id) stopAsking(); // or its row would stay as it is
    showChannels();
    $("[data-channel-status]", rowOf("channel", id)).focus();
    var using = (rules || []).filter(function (rl) { return rl.channels.indexOf(c.kind) >= 0; });
    toast(channelName(c.kind) + " channel confirmed. " + (!inPlan(c.kind) ? "Nothing is sent there, because webhooks are part of the Plus plan."
      : !rules || using.some(function (rl) { return rl.is_active; }) ? "Alerts can be sent there now."
      : using.length ? "Turn a rule on to get alerts there." : "Add a rule to get alerts there."), "ok");
    // A rule that fired before this waited for a confirmed channel, and is due
    // again now (worker/lib/channel-code.js). A failed read leaves the list.
    readList("rules", "/api/alerts/rules").then(function (r) { if (r.success) useRules(r); });
  }
  function channelGone(id) {
    var index = (channels || []).indexOf(byId(channels, id));
    channels = without(channels, id);
    showChannels();
    focusAfterRemoval("channel", Math.max(0, index));
    toast("That channel was already removed, so there is nothing to confirm.", "bad");
  }

  async function confirmCode(form) {
    var id = form.dataset.channelCode, field = form.querySelector("input"), button = form.querySelector("[type=submit]");
    if (button.getAttribute("aria-disabled")) return;
    startOver(form);
    var ready = busy(button, "Confirming…");
    // An incomplete code is not sent. It would not cost a try, but it can't be right.
    var r = field.value.length !== 8 ? { error: "invalid_code" }
      : await api("/api/alerts/channels/" + encodeURIComponent(id) + "/verify", { method: "POST", body: JSON.stringify({ code: field.value }) });
    ready();
    if (r.success) { channelConfirmed(id); return; }
    if (r.error === "channel_not_found") { channelGone(id); return; }
    var c = byId(channels, id), left = r.attempts_left;
    var over = { code_expired: "That code is no longer valid. Send a new code.", no_attempts_left: "There were too many wrong tries with that code. Send a new code." }[r.error] ||
      (r.error === "wrong_code" && left === 0 ? "That code is not right, and it was the last try. Send a new code." : null);
    if (over) {
      if (c) { c.code_expires_at = null; showCodeNote(c); }
      focusCode(form, false);
      sayCode(form, over, r.error === "wrong_code");
    } else if (r.error === "wrong_code" || r.error === "invalid_code") {
      focusCode(form, true);
      sayCode(form, r.error === "invalid_code" ? "Enter all 8 digits of the code."
        : "That code is not right. Check it and try again. You have " + left + (left === 1 ? " try left." : " tries left."), true);
    } else sayRefused(form, r, whyNot(r, "the channel", "confirmed"));
  }

  async function sendNewCode(button) {
    var form = button.form, id = form.dataset.channelCode;
    if (button.getAttribute("aria-disabled")) return;
    startOver(form);
    var ready = busy(button, "Sending…");
    var r = await api("/api/alerts/channels/" + encodeURIComponent(id) + "/code", { method: "POST" });
    ready();
    if (r.success && r.confirmed) { channelConfirmed(id); return; } // in another tab
    if (r.error === "channel_not_found") { channelGone(id); return; }
    var c = byId(channels, id);
    if (!c) return;
    if (r.success) {
      c.code_expires_at = r.code_expires_at;
      justSent[id] = "again";
      form.querySelector("input").value = "";
      showCodeNote(c);
      focusCode(form, true);
      toast("New code sent.", "ok");
      return;
    }
    if (r.error === "code_not_sent") { c.code_expires_at = null; showCodeNote(c); sayCode(form, whyNotSent(r, c)); return; }
    // Refused before anything was changed, so an older code is still valid.
    var limit = codeLimit(r, "no new code was sent");
    sayRefused(form, r, limit ? limit + (c.code_expires_at > Date.now() ? " The last code we sent still works." : "")
      : planLimit(r, "", c.kind === "webhook" ? "Webhook channels" : "Alerts", "no code was sent") || whyNot(r, "a new code", "sent"));
  }

  /* ---------- remove, in two steps ---------- */

  // The row that asks whether to remove it: { kind, id, at }, or null.
  var asking = null, removing = false;

  // The last cell of a row, or with `ask` the same cell at the second step.
  function removeCell(kind, item, ask) {
    var name = "Remove " + escapeHtml(kind === "channel" ? item.destination : "rule: " + ruleName(item));
    if (!ask) return '<button type="button" class="defi-btn defi-btn--ghost" data-' + kind + '-del="' + escapeHtml(item.id) + '" aria-label="' + name + '">Remove</button>';
    var then = kind === "channel" ? withoutChannel(item) : "";
    // tabindex: a click on the question itself must not take focus out of it.
    return '<div role="group" tabindex="-1" aria-label="' + name + '?">' +
      '<div style="margin-bottom:8px">Remove this ' + kind + '?<span id="remove-then">' + (then && " " + then) + "</span></div>" +
      '<div style="white-space:nowrap"><button type="button" class="defi-btn defi-btn--ghost" data-remove-yes aria-describedby="remove-then">Remove</button>' +
      '<button type="button" class="defi-btn defi-btn--ghost" data-remove-no style="margin-left:10px">Keep</button></div></div>';
  }
  // What removing a channel means for the rules.
  function withoutChannel(c) {
    if (!reachable(c)) return ""; // nothing is sent there
    var gone = "Alerts will no longer be sent there";
    if (!rules) return gone + ". A rule that is sent nowhere else stays on, but you will not hear from it.";
    var others = without(channels, String(c.id));
    var n = rules.filter(function (rl) { return sentTo(rl, channels) && !sentTo(rl, others); }).length;
    return gone + (n ? ", and " + n + (n === 1 ? " rule" : " rules") + " will be sent nowhere." : ".");
  }

  // Back to the single button.
  function stopAsking(focus) {
    var was = asking, row = was && rowOf(was.kind, was.id);
    asking = null;
    if (!row) return;
    row.lastElementChild.innerHTML = removeCell(was.kind, byId(was.kind === "channel" ? channels : rules, was.id));
    if (focus) row.lastElementChild.firstChild.focus();
    // The row was left as it was while the question stood in it (showRows).
    if (was.kind === "channel") showChannels(); else showRules();
  }
  function startAsking(kind, id) {
    stopAsking();
    var cell = rowOf(kind, id).lastElementChild;
    cell.innerHTML = removeCell(kind, byId(kind === "channel" ? channels : rules, id), true);
    cell.querySelector("[data-remove-yes]").focus();
    asking = { kind: kind, id: id, at: Date.now() };
  }

  async function remove(button) {
    var kind = asking.kind, id = asking.id, item = byId(kind === "channel" ? channels : rules, id);
    removing = true;
    button.textContent = "Removing…";
    var r = await api("/api/alerts/" + kind + "s/" + encodeURIComponent(id), { method: "DELETE" });
    removing = false;
    // Already gone (removed in another tab) is what was asked for.
    if (!r.success && r.error !== kind + "_not_found") {
      stopAsking(true);
      toast(whyNot(r, "the " + kind, "removed"), "bad", id);
      return;
    }
    asking = null;
    var index = $$("#" + kind + "s-tbody tr").indexOf(rowOf(kind, id));
    if (kind === "channel") {
      channels = without(channels, id);
      hideWebhookSecret(id);
      showChannels();
    } else {
      rules = without(rules, id);
      showRules();
    }
    focusAfterRemoval(kind, Math.max(0, index));
    toast(kind === "channel" ? channelName(item.kind) + " channel removed." : "Rule removed: " + ruleName(item) + ".", "ok", id);
  }

  /* ---------- rule form ---------- */

  function showRuleForm(show) {
    $("#rule-form").style.display = show ? "" : "none";
    $("#rule-new-btn").textContent = show ? "Cancel" : "+ Add rule";
    sayField($("#rule-threshold"));
    sayField($("#rule-token"));
    updateRuleThresholdHint();
    if (show) refreshRuleFormOptions();
  }

  async function refreshRuleFormOptions() {
    updateRuleThresholdHint();
    // Wallets dropdown
    var snap = window.DefiAuth.snapshot();
    var sel = $("#rule-wallet");
    sel.innerHTML = snap.wallets.map(function (w) {
      return '<option value="' + w.wallet_address + '">' + fmtAddr(w.wallet_address) +
        (w.label ? " — " + escapeHtml(w.label) : "") + "</option>";
    }).join("");
    if (!snap.wallets.length) {
      sel.innerHTML = snap.walletsError != null
        ? '<option value="">Your linked wallets could not be loaded</option>'
        : '<option value="">No linked wallets — add one in the wallet picker</option>';
    }

    // Channel checkboxes: read again, so that one added in another tab is here.
    var box = $("#rule-channels");
    if (!box.firstElementChild) box.innerHTML = '<span role="status" style="color:var(--defi-text-dim);font-size:12px">Loading your delivery channels…</span>';
    var r = await readList("channels", "/api/alerts/channels");
    if (r.success) useChannels(r);
    else box.innerHTML = '<span role="status" style="color:var(--defi-text-dim);font-size:12px">Your delivery channels could not be loaded. Nothing was changed.</span>';
  }

  // The channels to choose from. A rule names kinds of channel, and goes to every
  // confirmed one of them (sentTo), so there is one box for a kind, with all the
  // addresses it stands for. What is ticked stays ticked; the first time there is
  // a choice, its first one is.
  function showRuleChannels(list) {
    var box = $("#rule-channels"), before = $$("input:enabled", box), aside = '<span style="font-size:12px;color:var(--defi-warn)">';
    var focused = box.contains(document.activeElement) && document.activeElement.dataset.channelKind;
    var ticked = before.filter(function (i) { return i.checked; }).map(function (i) { return i.dataset.channelKind; });
    var kinds = Object.keys(CHANNEL_NAME).filter(function (k) { return list.some(function (c) { return c.kind === k; }); });
    var ready = kinds.filter(function (k) { return list.some(function (c) { return c.kind === k && reachable(c); }); });
    if (!before.length) ticked = ready.slice(0, 1);
    var waits = list.some(function (c) { return !c.is_verified && inPlan(c.kind); });
    var note = ready.length ? "" : (waits ? "Confirm" : "Add") + " a delivery channel above first.";
    box.innerHTML = kinds.map(function (k) {
      var on = ready.indexOf(k) >= 0;
      return (
        // A destination is shown as it was typed, and can wrap.
        '<label style="display:inline-flex;align-items:center;gap:6px;font-size:13px;text-transform:none;letter-spacing:normal;overflow-wrap:anywhere;color:' +
        (on ? "var(--defi-text)" : "var(--defi-text-muted)") + '">' +
          '<input type="checkbox" data-channel-kind="' + k + '"' + (on ? "" : " disabled") + (on && ticked.indexOf(k) >= 0 ? " checked" : "") + ">" +
          '<span><span aria-hidden="true">' + channelIcon(k) + "</span> " + channelName(k) + ": " + list.filter(function (c) { return c.kind === k; }).map(function (c) {
            return escapeHtml(shortPlace(c)) + (c.is_verified ? "" : " " + aside + "(not confirmed)</span>");
          }).join(", ") + (inPlan(k) ? "" : " " + aside + "(part of the Plus plan)</span>") +
        "</span></label>"
      );
    }).join("") + (note && '<span style="flex:1 1 100%;color:var(--defi-text-dim);font-size:12px">' + note + "</span>");
    var again = focused && $$("input", box).find(function (i) { return i.dataset.channelKind === focused; });
    if (again) again.focus();
  }

  // The number in a text, or null when it is not clear which one is meant. A
  // comma can be a decimal comma, as in "1,3". In a price "1,800" can also be
  // eighteen hundred, and reading it as 1.8 would make a rule that never fires.
  function typedNumber(text, price) {
    if (!/^(\d+|\d*[.,]\d+)$/.test(text) || (price && /^[1-9]\d{0,2},\d{3}$/.test(text))) return null;
    return Number(text.replace(",", "."));
  }

  function updateRuleThresholdHint() {
    var kind = $("#rule-kind").value;
    var label = $("#rule-threshold-label");
    var input = $("#rule-threshold");
    // Thresholds here use the evaluator's real semantics: HF and price rules
    // fire on crossing the threshold, liquidation_risk fires while HF sits
    // below it (default 1.1), score_change fires on a drop of >= delta.
    var hints = {
      health_factor:    { label: "HF threshold (alert if below)", placeholder: "1.5" },
      score_change:     { label: "Drop in points", placeholder: "30" },
      liquidation_risk: { label: "HF liquidation threshold", placeholder: "1.1" },
      price:            { label: "Token price USD (alert if below)", placeholder: "1800" },
      protocol_event:   { label: "Protocol, written like aave-v3", placeholder: "aave-v3" },
    }[kind];
    // approval_change has no threshold — any new risky approval alerts.
    var thGroup = $("#rule-threshold-group");
    if (!hints) {
      thGroup.style.display = "none";
      input.disabled = true; // what is hidden must not hold the form back
    } else {
      thGroup.style.display = "";
      input.disabled = false;
      label.textContent = hints.label;
      input.placeholder = hints.placeholder;
    }
    var tokenGroup = $("#rule-token-group");
    if (tokenGroup) tokenGroup.style.display = kind === "price" ? "" : "none";
    if (tokenGroup) $("#rule-token").disabled = kind !== "price";
  }

  async function submitRule(ev) {
    ev.preventDefault();
    var wallet = $("#rule-wallet").value;
    if (!wallet) { toast("Link a wallet first.", "warn"); return; }
    var kind = $("#rule-kind").value;
    var field = $("#rule-threshold"), threshold = field.value.trim();
    var limit = kind === "score_change" && !/^\d+$/.test(threshold) ? null : typedNumber(threshold, kind === "price");
    var tokenField = $("#rule-token"), token = tokenField.value.trim();
    sayField(field);
    sayField(tokenField);
    window.DefiToast.hide();
    if (kind === "price" && !/^0x[0-9a-fA-F]{40}$/.test(token)) {
      sayField(tokenField, "Enter the token's contract address: 0x and then 40 letters and digits, such as 0x" + "12ab".repeat(10) + ".");
      return;
    }
    if (kind !== "approval_change" && kind !== "protocol_event" && !(limit > 0)) {
      sayField(field, kind === "price" ? "Enter a price above 0 without a thousands separator, such as 1800 or 0.95."
        : kind === "score_change" ? "Enter a whole number of points above 0, such as 30."
        : "Enter a number above 0, such as " + field.placeholder + ".");
      return;
    }
    var cooldown = parseInt($("#rule-cooldown").value, 10) || 60;
    var channels = $$("#rule-channels input[type=checkbox]:checked").map(function (c) {
      return c.dataset.channelKind;
    });
    if (!channels.length) {
      var note = $("#rule-channels > span"); // still loading, not readable, or none that can be used
      toast(note ? note.textContent : "Pick at least one delivery channel.", "warn");
      return;
    }

    // Build params using the names the evaluators actually read
    // (worker/lib/alerts.js PARAM_DEFAULTS). The previous names here — lt,
    // drop, gte, lt_usd — matched nothing, so every user-set threshold was
    // silently ignored and the evaluator defaults applied instead.
    var params = {};
    if (kind === "health_factor")     params = { threshold: limit, direction: "below" };
    else if (kind === "score_change") params = { delta: limit, direction: "down" };
    else if (kind === "liquidation_risk") params = { threshold: limit };
    else if (kind === "approval_change") params = {};
    else if (kind === "price") params = { token: token, chain: "ethereum", threshold: limit, direction: "below" };
    else if (kind === "protocol_event") params = { protocol: threshold };

    var btn = $("#rule-form button[type=submit]");
    btn.disabled = true;
    var before = rules, sent = JSON.stringify([kind, wallet.toLowerCase(), params, channels, cooldown * 60]);
    var r = await api("/api/alerts/rules", {
      method: "POST",
      body: JSON.stringify({
        wallet_address: wallet, kind: kind, params: params,
        channels: channels, cooldown_secs: cooldown * 60,
      }),
    });
    if (!r.__status && await addedUnheard("rules", before, function (rl) {
      return JSON.stringify([rl.kind, rl.wallet_address, rl.params, rl.channels, rl.cooldown_secs]) === sent;
    })) r = { success: true };
    btn.disabled = false;
    var here = at("#rule-form");
    if (!r.success) {
      if (here) btn.focus();
      var full = planLimit(r, "alert rules", "Alerts");
      toast(full ||
        (r.error === "wallet_not_linked_to_user" ? "That wallet is no longer linked to your account, so the rule was not added. Link it again first."
        : r.error === "invalid_price_params" ? "The rule was not added. Enter a price above 0 and the token's contract address."
        : whyNot(r, "the rule", "added")), full ? "warn" : "bad");
      return;
    }
    showRuleForm(false);
    if (here) $("#rule-new-btn").focus();
    toast("Rule added and turned on: " + ruleName({ kind: kind, params: params, wallet_address: wallet }) + ".", "ok");
    await renderRules();
  }

  function describeParams(kind, params) {
    if (!params) return "";
    // Old rules may carry the first names of two settings (lt, drop). The
    // evaluator reads them too (worker/lib/alerts.js namedParams), so what is
    // shown here is the value the rule fires at.
    if (kind === "health_factor")     return "< " + (params.threshold ?? params.lt ?? 1.5);
    if (kind === "score_change")      return "−" + (params.delta ?? params.drop ?? 50) + " pts";
    if (kind === "liquidation_risk")  return "HF < " + (params.threshold ?? 1.1);
    if (kind === "approval_change")   return "any new risky approval";
    if (kind === "price")             return (params.direction === "above" ? "> $" : "< $") + params.threshold + " (token " + fmtAddr(params.token) + ")";
    if (kind === "protocol_event")    return params.protocol || "";
    return JSON.stringify(params);
  }

  // Which rule, for the name of its controls and for messages about it:
  // "health factor below 1.3 for 0x1111…1111".
  function ruleName(rl) {
    var p = rl.params || {}, side = p.direction === "above" ? "above " : "below ";
    var what = {
      health_factor:    "health factor " + side + (p.threshold ?? p.lt ?? 1.5),
      score_change:     "score " + ({ down: "drop", up: "rise" }[p.direction || (p.delta == null && p.drop != null ? "down" : "")] || "change") + " of " + (p.delta ?? p.drop ?? 50) + " points or more",
      liquidation_risk: "liquidation risk, health factor below " + (p.threshold ?? 1.1),
      approval_change:  "any new risky approval",
      price:            "price of token " + fmtAddr(p.token) + " " + side + "$" + p.threshold,
    }[rl.kind] || words(rl.kind);
    return what + " for " + fmtAddr(rl.wallet_address);
  }

  // A value rounded, but never so far that it seems to be on the other side of
  // the limit it is shown beside: the rule compares the exact one.
  function beside(limit, value, least) {
    var digits = value > 0 && value < 1 ? 2 - Math.floor(Math.log10(value)) : 2;
    while (digits < 12 && (Number(value.toFixed(digits)) - limit) * (value - limit) <= 0) digits++;
    return value.toLocaleString("en-US", { minimumFractionDigits: least, maximumFractionDigits: digits });
  }

  // Two places. A reading below 1, or below the rule's own limit, never shows
  // as that limit: 0.997 is "0.99", because the loan can already be liquidated.
  function healthText(hf, limit) {
    var text = hf.toFixed(2);
    var crosses = [1, limit].some(function (l) { return typeof l === "number" && hf < l && Number(text) >= l; });
    return crosses ? (Math.floor(hf * 100) / 100).toFixed(2) : text;
  }

  // What the evaluator last actually read, per kind, from `last_value`.
  //
  // The cron writes this on EVERY tick whether or not the rule fires
  // (cron.js: "Always update last_value so next tick has reference"), so it is
  // the rule's last reading, with the time it was taken in `at` — no extra
  // request, no subrequest, just a column on a row this page already fetches.
  //
  // Returns null when there is nothing honest to say. `snapshot` is legitimately
  // null for a rule that has never been evaluated and for protocol_event with no
  // open event, and "no reading" must not render as a zero.
  function describeReading(kind, snap, params) {
    var p = params || {};
    if (!snap || typeof snap !== "object") return null;
    if (kind === "health_factor" || kind === "liquidation_risk") {
      if (typeof snap.hf !== "number") return null;
      var limit = p.threshold ?? p.lt ?? (kind === "health_factor" ? 1.5 : 1.1);
      return "HF " + (p.direction === "above" ? beside(limit, snap.hf, 2) : healthText(snap.hf, limit));
    }
    if (kind === "price") {
      return typeof snap.price === "number" ? "$" + beside(p.threshold, snap.price, snap.price % 1 ? 2 : 0) : null;
    }
    if (kind === "score_change") {
      if (typeof snap.score !== "number") return null;
      var d = typeof snap.delta === "number" ? snap.delta : null;
      return "score " + snap.score + (d == null ? "" : " (" + (d > 0 ? "+" : "") + d + ")");
    }
    if (kind === "approval_change") {
      return Array.isArray(snap.approvals)
        ? snap.approvals.length + " approval" + (snap.approvals.length === 1 ? "" : "s") : null;
    }
    return null;
  }

  // Alerts go to confirmed channels, and to webhooks only from Plus on. A rule
  // names kinds of channel, and while it is on it goes to every such channel of
  // them (dispatchRule() in worker/handlers/cron.js).
  function inPlan(kind) { return kind !== "webhook" || window.DefiAuth.snapshot().tier !== "pro"; }
  function reachable(c) { return !ended && !!c.is_verified && inPlan(c.kind); }
  function sentTo(rl, list) {
    return rl.is_active && list.some(function (c) { return reachable(c) && rl.channels.indexOf(c.kind) >= 0; });
  }
  // What is missing before a rule that is on can send anything, or "". Nothing
  // is said when the channels could not be read, or when no rule sends anything.
  function whySilent(rl) {
    if (ended || !channels || !rl.is_active || sentTo(rl, channels)) return "";
    var kinds = rl.channels, name = function (k) { return k === "telegram" ? "Telegram" : k; };
    var mine = kinds.filter(function (k) { return channels.some(function (c) { return c.kind === k; }); });
    var waiting = mine.filter(inPlan);
    return waiting.length ? "Nothing is sent until your " + waiting.map(name).join(" or ") + " channel is confirmed."
      : mine.length ? "Nothing is sent, because webhooks are part of the Plus plan."
      : "Nothing is sent, because you have no " + kinds.map(name).join(" or ") + " channel.";
  }

  async function renderRules() { useRules(await readList("rules", "/api/alerts/rules")); }
  function useRules(r) {
    rules = showLoadFailure("rules", r) ? null : r.rules || [];
    // Each kind of channel once: older rules can name one twice.
    (rules || []).forEach(function (rl) { rl.channels = (rl.channels || []).filter(function (k, i, all) { return all.indexOf(k) === i; }); });
    showRules();
  }

  function showRules() {
    if (!rules) return;
    showRows("rule", rules, function (rl) {
      var reading = describeReading(rl.kind, rl.last_value, rl.params), silent = whySilent(rl);
      // A rule can be active, matching, and still silent because it is inside
      // its cooldown window. That is the state people read as "broken", so it
      // gets said outright rather than left to look like a rule not firing.
      var cooling = rl.is_cooling_down
        ? '<div style="margin-top:4px;font-size:12px;color:var(--defi-warn)">Cooling down' +
          (rl.next_eligible_at ? " · next " + fmtDate(rl.next_eligible_at) : "") + "</div>"
        : "";
      var name = escapeHtml(ruleName(rl));
      return (
        '<tr role="row">' +
          '<td role="cell" data-label="Wallet" style="white-space:nowrap"><code>' + escapeHtml(fmtAddr(rl.wallet_address)) + "</code></td>" +
          '<td role="cell" data-label="Trigger">' + escapeHtml(KIND_LABELS[rl.kind] || rl.kind) + "</td>" +
          '<td role="cell" data-label="Threshold">' + escapeHtml(describeParams(rl.kind, rl.params)) + "</td>" +
          '<td role="cell" data-label="Now" style="font-family:var(--defi-font-mono);font-size:12px;color:' +
            (reading ? "var(--defi-good)" : "var(--defi-text-muted)") + '">' +
            (reading ? escapeHtml(reading) : "no reading yet") + "</td>" +
          '<td role="cell" data-label="Channels">' + escapeHtml(rl.channels.map(channelName).join(", ")) +
            (silent && '<div style="margin-top:4px;font-size:12px;color:var(--defi-warn)">' + escapeHtml(silent) + "</div>") + "</td>" +
          '<td role="cell" data-label="Active"><label class="defi-switch"><input type="checkbox" role="switch" data-rule-toggle="' + escapeHtml(rl.id) + '" ' +
            'aria-label="Rule active: ' + name + '"' + (rl.is_active ? " checked" : "") + '><span aria-hidden="true"></span></label>' + cooling + "</td>" +
          '<td role="cell" data-label="Last fired" style="color:var(--defi-text-dim);font-size:12px">' + fmtDate(rl.last_fired_at) +
            // Separating "last fired" from "last reading" is the difference
            // between a rule that is quiet and a rule that is not running. The
            // time goes with the value, which stays when nothing could be read.
            (reading && rl.last_value.at ? '<div style="font-size:12px;color:var(--defi-text-muted);margin-top:3px">last reading ' +
            fmtDate(rl.last_value.at) + "</div>" : "") + "</td>" +
          '<td role="cell">' + removeCell("rule", rl) + "</td>" +
        "</tr>"
      );
    });
  }

  // The switch moves at once and goes back when the change was not saved.
  async function toggleRule(input) {
    var rl = byId(rules, input.dataset.ruleToggle), on = input.checked;
    input.setAttribute("aria-disabled", "true"); // until this one is answered
    var r = await api("/api/alerts/rules/" + encodeURIComponent(rl.id), {
      method: "PUT", body: JSON.stringify({ is_active: on }),
    });
    input.removeAttribute("aria-disabled");
    if (r.success) {
      rl.is_active = on;
      showRules(); // what is missing before it can send anything
      toast("Rule turned " + (on ? "on" : "off") + ": " + ruleName(rl) + "." + (on && ended ? " It starts when you have a paid plan again." : ""), "ok", rl.id);
      return;
    }
    input.checked = !on;
    if (r.error === "rule_not_found") {
      var index = (rules || []).indexOf(rl);
      await renderRules();
      focusAfterRemoval("rule", index);
      toast("That rule was already removed, so there is nothing to turn " + (on ? "on." : "off."), "bad");
    } else if (r.error === "wallet_not_linked_to_user") {
      toast("The rule is still off, because " + fmtAddr(rl.wallet_address) + " is no longer linked to your account. Link it again first.", "bad");
    } else {
      toast(whyNot(r, "the rule \u201c" + ruleName(rl) + "\u201d", on ? "turned on" : "turned off"), "bad", rl.id);
    }
  }

  /* ---------- deliveries ---------- */

  // Where a line of the list was sent, or "" when that is not known. Removing a
  // channel takes it off its lines. Only a rule without a confirmed channel
  // writes a line that never had one.
  function wentTo(d) {
    if (!channels || (d.reason || d.error_message) === "no_verified_channel") return "";
    var c = byId(channels, String(d.channel_id));
    return (c ? channelName(c.kind) + " " + shortPlace(c) : "Removed channel") + " · ";
  }

  // Which wallet a line is about: its label, or else its address in short. ""
  // when the rule is gone or the rules could not be read.
  function aboutWallet(d) {
    var rl = byId(rules, String(d.rule_id));
    if (!rl) return "";
    var w = window.DefiAuth.snapshot().wallets.find(function (x) { return x.wallet_address.toLowerCase() === rl.wallet_address; });
    return '<span style="white-space:' + (w && w.label ? 'normal">' + escapeHtml(w.label) : 'nowrap">' + fmtAddr(rl.wallet_address)) + "</span> · ";
  }

  async function renderDeliveries() {
    var r = await readList("deliveries", "/api/alerts/deliveries?limit=25");
    if (showLoadFailure("deliveries", r)) return;
    var rows = r.deliveries || [];
    var failed = rows.filter(function (d) { return d.status === "failed" && d.error_message; });
    if (failed.length) console.info("[alerts] not delivered:", failed.map(function (d) { return d.id + " " + d.error_message; }));
    var list = $("#deliveries-list");
    if (!rows.length) { $("#deliveries-empty").style.display = ""; list.innerHTML = ""; return; }
    $("#deliveries-empty").style.display = "none";
    list.innerHTML = rows.map(function (d) {
      var v = deliveryView(d);
      return (
        '<div class="defi-alert-item" data-delivery-tone="' + v.tone + '">' +
          '<span class="defi-alert-item__dot" style="background:' + v.color + '" aria-hidden="true"></span>' +
          '<div class="defi-alert-item__body">' +
            '<div class="defi-alert-item__title">' + escapeHtml(v.summary) + "</div>" +
            '<div class="defi-alert-item__meta" style="overflow-wrap:anywhere">' +
              fmtDate(d.fired_at) + " · " + aboutWallet(d) + escapeHtml(wentTo(d) + v.label) + (v.reason ? " · " + escapeHtml(v.reason) : "") +
            "</div>" +
          "</div>" +
        "</div>"
      );
    }).join("");
  }

  /* ---------- top-level: react to auth state ---------- */

  function applyAuthState(s) {
    var signinReq = $("#alerts-signin-required");
    var paywall = $("#alerts-paywall");
    var app = $("#alerts-app");
    if (!s.isSignedIn) {
      signinReq.style.display = "";
      paywall.style.display = "none";
      app.style.display = "none";
      ended = false;
      return;
    }
    signinReq.style.display = "none";
    $$("[data-channel-code]").forEach(function (form) { if (form.waitsForSignIn) sayRefused(form, {}); });
    var free = s.tier === "free", sub = s.subscription || {}, before = ended;
    ended = free && (sub.status === "canceled" || sub.status === "past_due" || !!sub.cancel_at_period_end);
    paywall.style.display = free ? "" : "none";
    // A last payment that did not go through, or a plan that was ended.
    var unpaid = ended && sub.status === "past_due" && !sub.cancel_at_period_end;
    $("#alerts-plan-canceled").hidden = unpaid;
    $("#alerts-plan-unpaid").hidden = !unpaid;
    paywall.querySelector("a").textContent = unpaid ? "Update payment" : "Upgrade →";
    if (!ended || !before) {
      // A plan that ends while the lists are on the page leaves them there.
      var note = $("#alerts-plan-ended"), at = document.activeElement, open = ended && app.style.display !== "none";
      note.style.display = open ? "" : "none";
      app.style.display = free && !open ? "none" : "";
      $$("[data-needs-plan]").forEach(function (el) { el.style.display = ended ? "none" : ""; });
      if (ended) { showChannelForm(false); showRuleForm(false); $$(".defi-code").forEach(function (form) { form.remove(); }); }
      if (open && at !== document.body && !at.getClientRects().length) note.focus();
    }
    if (free && !ended) return;
    // Hydrate everything
    renderChannels().then(renderRules).then(function () {
      // After a plan has ended, the lists are for someone who has set something
      // up, or when that is not known.
      var none = channels && !channels.length && rules && !rules.length;
      if (ended && !(none && before)) $("#alerts-plan-ended").style.display = app.style.display = none ? "none" : "";
      return renderDeliveries();
    });
  }

  /* ---------- wire up ---------- */

  document.addEventListener("DOMContentLoaded", function () {
    if (!window.DefiAuth) return;

    // Channel form
    // Too late to cancel once a channel is being added.
    function adding() { return $("#channel-form [type=submit]").getAttribute("aria-disabled"); }
    $("#channel-new-btn").addEventListener("click", function () {
      if (!adding()) showChannelForm($("#channel-form").style.display === "none");
    });
    $("#channel-cancel").addEventListener("click", function () {
      if (adding()) return;
      showChannelForm(false);
      $("#channel-new-btn").focus();
    });
    $("#channel-kind").addEventListener("change", function () { sayField($("#channel-destination")); updateChannelForm(); });
    $("#channel-form").addEventListener("submit", submitChannel);

    // Rule form
    $("#rule-new-btn").addEventListener("click", function () {
      showRuleForm($("#rule-form").style.display === "none");
    });
    $("#rule-cancel").addEventListener("click", function () { showRuleForm(false); $("#rule-new-btn").focus(); });
    $("#rule-kind").addEventListener("change", function () { sayField($("#rule-threshold")); sayField($("#rule-token")); updateRuleThresholdHint(); });
    $("#rule-form").addEventListener("submit", submitRule);

    // Delegated row actions
    document.addEventListener("click", function (ev) {
      var button = ev.target.closest("button");
      if (button && button.closest("#channels-tbody, #rules-tbody")) {
        // The second half of a double click, or of a quick double press, is
        // not an answer to the question that the first half asked. Nor does it
        // try the same code again, which would cost a second try.
        if (ev.detail > 1) ev.preventDefault();
        if (removing || ev.detail > 1) return;
        if (button.dataset.channelDel) startAsking("channel", button.dataset.channelDel);
        else if (button.dataset.ruleDel) startAsking("rule", button.dataset.ruleDel);
        else if (button.hasAttribute("data-remove-yes")) { if (Date.now() - asking.at > 500) remove(button); }
        else if (button.hasAttribute("data-remove-no")) stopAsking(true);
        else if (button.hasAttribute("data-channel-resend")) sendNewCode(button);
        return;
      }
      if (button && button.hasAttribute("data-webhook-secret-dismiss")) {
        // On to the code of that channel, when it still needs one.
        var id = button.closest("[data-secret-of]").dataset.secretOf, form = codeForm(id);
        hideWebhookSecret(id);
        if (form) focusCode(form, byId(channels, id).code_expires_at);
        else adder("channel").focus();
        return;
      }
      // One change of a switch at a time.
      if (ev.target.matches("[data-rule-toggle][aria-disabled]")) ev.preventDefault();
    });
    document.addEventListener("change", function (ev) {
      var t = ev.target.closest("[data-rule-toggle]");
      if (t) toggleRule(t);
    });
    document.addEventListener("submit", function (ev) {
      if (!ev.target.matches("[data-channel-code]")) return;
      ev.preventDefault();
      confirmCode(ev.target);
    });
    document.addEventListener("input", function (ev) {
      if (ev.target.matches("[data-channel-code] input")) tidyCode(ev.target);
      else if (ev.target.getAttribute("aria-invalid")) sayField(ev.target);
    });
    document.addEventListener("keydown", function (ev) {
      // A held Enter key is one press: not one try of a code after another, and
      // not an answer to whatever comes up next.
      if (ev.repeat && ev.key === "Enter" && ev.target.closest("#alerts-app")) ev.preventDefault();
      if (!asking || !ev.target.closest("#channels-tbody [role=group], #rules-tbody [role=group]")) return;
      if (ev.key === "Escape") { ev.preventDefault(); if (!removing) stopAsking(true); }
      // A held Enter key must not run through both steps.
      else if (ev.repeat && ev.key !== "Tab") ev.preventDefault();
    });

    // The first-run tour adds a channel and a rule (onboarding-rule.js).
    document.addEventListener("defi:alerts-changed", function () { renderChannels().then(renderRules); });
    window.DefiAuth.subscribe(applyAuthState);
    window.DefiAuth.init().then(function () { applyAuthState(window.DefiAuth.snapshot()); });
  });
})();
