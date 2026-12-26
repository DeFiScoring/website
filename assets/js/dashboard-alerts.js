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
    quiet_period: "held for your quiet hours", rate_limited: "channel rate limit reached", no_verified_channel: "no verified channel",
    send_error: "send failed, will retry", max_attempts: "gave up after the last retry",
    outcome_unknown: "delivery could not be confirmed; not resent automatically", already_delivered: "already delivered",
    confirmed_delivered: "confirmed by our support team", confirmed_not_delivered: "did not arrive",
    digest: "sent in a digest", digest_overflow: "counted in a digest summary (the digest was capped)", grouped: "sent with related alerts",
  };
  var TONE_COLOR = { success: "var(--defi-good)", error: "var(--defi-bad)", warning: "var(--defi-warn)", pending: "var(--defi-warn)", muted: "var(--defi-muted, #8a8f98)" };
  function words(s) { return String(s).replace(/[_:]+/g, " ").trim(); }
  // One row of the list as data: { tone, color, label, reason, summary }.
  // The summary is built from what the writer stores ({ kind, reason,
  // snapshot }); it never shows the raw JSON snapshot.
  function deliveryView(d) {
    d = d || {};
    var v = DELIVERY_VIEW[d.status] || { tone: "warning", label: "Unknown status (" + words(d.status || "none") + ")" };
    var p = d.payload || {};
    var summary = p.summary ? String(p.summary) : (KIND_LABELS[p.kind] || "Alert") + (p.reason ? ": " + words(p.reason) : "");
    var reason = d.reason ? (DELIVERY_REASON[d.reason] || words(d.reason)) : (d.status === "failed" && d.error_message ? words(d.error_message) : null);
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

  // Never rejects: no answer at all is __status 0.
  function api(path, opts) {
    opts = opts || {};
    return fetch(WORKER + path, Object.assign({
      credentials: "include",
      headers: Object.assign({ "content-type": "application/json" }, opts.headers || {}),
    }, opts)).then(function (r) {
      return r.json().then(function (j) { j.__status = r.status; return j; }).catch(function () {
        return { success: false, error: "non_json_response", __status: r.status };
      });
    }, function () { return { success: false, error: "no_answer", __status: 0 }; });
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
  function planLimit(r, things, feature) {
    var plan = capitalise(r.current_tier);
    if (r.error === "channel_limit_reached" || r.error === "alert_limit_reached") {
      return "Your " + plan + " plan includes " + r.limit + " " + things + " and you have " + r.current + ", so nothing was added. " +
        "Remove " + (r.current > r.limit ? r.current - r.limit + 1 : "one") + " to make room" + (r.current_tier === "pro" ? ", or choose a larger plan." : ".");
    }
    if (r.error !== "upgrade_required") return null;
    return feature + " are part of the " + capitalise(r.required_tier) + " plan. You are on " + plan + ", so nothing was added.";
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
    if (show) updateChannelForm();
  }
  // Field shape per channel kind. The worker validates all three server-side
  // (email regex, numeric chat id, and validateWebhookUrl's SSRF guard), so
  // this only has to get the user to a plausible value — it is not the check.
  var CHANNEL_FIELDS = {
    email:    { label: "Email address",     type: "email", placeholder: "you@example.com", hint: null },
    telegram: { label: "Telegram chat ID",  type: "text",  placeholder: "123456789",       hint: "#telegram-hint" },
    webhook:  { label: "Webhook URL",       type: "url",   placeholder: "https://hooks.example.com/defiscoring", hint: "#webhook-hint" },
  };

  function updateChannelForm() {
    var kind = $("#channel-kind").value;
    var spec = CHANNEL_FIELDS[kind] || CHANNEL_FIELDS.email;
    var input = $("#channel-destination");
    $("#channel-destination-label").textContent = spec.label;
    input.type = spec.type;
    input.placeholder = spec.placeholder;
    Object.keys(CHANNEL_FIELDS).forEach(function (k) {
      var sel = CHANNEL_FIELDS[k].hint;
      var el = sel && $(sel);
      if (el) el.style.display = (k === kind && spec.hint) ? "" : "none";
    });
  }

  // No answer can also mean that something was added and only the answer got
  // lost. Then the list has an item that was not there before, and a second try
  // would only add it again. Returns it, or nothing when that is not known.
  async function addedUnheard(list, before, same) {
    var r = before && await api("/api/alerts/" + list);
    return r && r.success && (r[list] || []).find(function (item) { return !byId(before, String(item.id)) && same(item); });
  }

  async function submitChannel(ev) {
    ev.preventDefault();
    var kind = $("#channel-kind").value;
    var destination = $("#channel-destination").value.trim();
    var label = $("#channel-label").value.trim();
    var btn = $("#channel-form button[type=submit]");
    btn.disabled = true;
    var r = await api("/api/alerts/channels", {
      method: "POST",
      body: JSON.stringify({ kind: kind, destination: destination, label: label || null }),
    });
    btn.disabled = false;
    var here = at("#channel-form");
    if (!r.success) {
      var bad = badDestination(r);
      if (here) (bad ? $("#channel-destination") : btn).focus();
      var limit = planLimit(r, "delivery channels", kind === "webhook" ? "Webhook channels" : "Alerts");
      toast(bad || limit || whyNot(r, "the channel", "added"), limit ? "warn" : "bad");
      return;
    }
    $("#channel-destination").value = "";
    $("#channel-label").value = "";
    showChannelForm(false);
    if (here) $("#channel-new-btn").focus();
    // The signing secret is returned once and never again: the column holds it
    // but no endpoint reads it back. It gets a panel the user has to dismiss,
    // not a message that disappears on a timer.
    if (r.secret) {
      showWebhookSecret(r.secret, r.secret_notice);
      if (here) $("#webhook-secret").focus();
    }
    toast(channelName(kind) + " channel added. It is pending: no alerts are sent to it until it is verified." +
      (r.secret ? " Copy its signing secret now, it is shown only once." : ""), "ok");
    await renderChannels();
  }

  // A secret shown once needs somewhere it cannot be missed. Rendered inline
  // above the channel table and dismissed by hand, because a message that
  // times out is not a place to publish a credential the user cannot recover.
  function showWebhookSecret(secret, notice) {
    var host = $("#webhook-secret");
    host.innerHTML =
      '<div class="defi-card__title" style="display:flex;justify-content:space-between;align-items:center;gap:12px">' +
        "<span>Webhook signing secret</span>" +
        '<button type="button" class="defi-btn defi-btn--ghost" data-webhook-secret-dismiss>Done</button>' +
      "</div>" +
      '<p style="margin:6px 0 10px;font-size:12.5px;color:var(--defi-text-dim);line-height:1.55">' +
        escapeHtml(notice || "Copy this now — it is shown once and cannot be retrieved later.") +
      "</p>" +
      '<code style="display:block;padding:10px 12px;border-radius:8px;background:var(--defi-bg-3);' +
      'border:1px solid var(--defi-border);font-family:var(--defi-font-mono);font-size:12.5px;' +
      'word-break:break-all;color:var(--defi-accent)">' + escapeHtml(secret) + "</code>";
    host.style.display = "";
  }

  // A failed load is not an empty list (#1043). Before this, a 401 after the
  // session ended, a 5xx or a network error all rendered "No rules
  // configured yet", which reads as the user's rules having been deleted.
  // Shows the failure in place of the empty state and the table, and says
  // nothing was changed. Returns true when the load failed.
  function showLoadFailure(kind, r) {
    var host = $("#" + kind + "-error");
    var ok = !!(r && r.success);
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
      : '<p style="margin:0 0 14px">Your ' + what + " could not be loaded just now. Nothing was changed.</p>" +
        '<button type="button" class="defi-btn defi-btn--ghost" style="min-height:44px" data-alerts-retry>Try again</button>';
    var retry = host.querySelector("[data-alerts-retry]");
    if (retry) retry.addEventListener("click", async function () {
      await renderChannels(); await renderRules(); await renderDeliveries();
      // This button is gone. Focus moves to the one that took its place, or to
      // the title of the list that is there now.
      var next = host.querySelector("a, button");
      if (at(host)) (next || host.parentNode.querySelector(".defi-card__title [tabindex]")).focus();
      if (next && next.matches("[data-alerts-retry]")) toast("Your " + what + " still could not be loaded. Try again in a few minutes.", "bad");
    });
    return true;
  }

  // The rows on show, for the actions of each one. null: not read, or not
  // readable, which is not the same as none.
  var channels = [], rules = null;
  function byId(list, id) { return (list || []).find(function (x) { return String(x.id) === id; }); }
  // After a row is gone: the button of the row now in its place, or of the
  // one before it, or the button that adds a new one.
  function focusAfterRemoval(kind, index) {
    if (!at("#" + kind + "s-table")) return;
    var left = $$("[data-" + kind + "-del]");
    (left[Math.min(index, left.length - 1)] || $("#" + kind + "-new-btn")).focus();
  }

  async function renderChannels() {
    var r = await api("/api/alerts/channels");
    if (showLoadFailure("channels", r)) return [];
    var rows = channels = r.channels || [];
    var tbody = $("#channels-tbody");
    if (!rows.length) {
      $("#channels-empty").style.display = "";
      $("#channels-table").style.display = "none";
      tbody.innerHTML = "";
      return rows;
    }
    $("#channels-empty").style.display = "none";
    $("#channels-table").style.display = "";
    tbody.innerHTML = rows.map(function (c) {
      var status = c.is_verified
        ? '<span style="color:var(--defi-good)">✓ Verified</span>'
        : '<span style="color:var(--defi-warn)">Pending</span>';
      return (
        '<tr role="row">' +
          '<td role="cell" data-label="Type" style="white-space:nowrap"><span aria-hidden="true">' + channelIcon(c.kind) + "</span> " + escapeHtml(channelName(c.kind)) + "</td>" +
          '<td role="cell" data-label="Destination" style="overflow-wrap:anywhere"><code>' + escapeHtml(c.destination) + "</code>" +
          (c.label ? ' <span style="color:var(--defi-text-dim);font-size:12px">· ' + escapeHtml(c.label) + "</span>" : "") + "</td>" +
          '<td role="cell" data-label="Status" style="white-space:nowrap">' + status + "</td>" +
          '<td role="cell" data-label="Added" style="color:var(--defi-text-dim);font-size:12px">' + fmtDate(c.created_at) + "</td>" +
          '<td role="cell"><button type="button" class="defi-btn defi-btn--ghost" data-channel-del="' + escapeHtml(c.id) + '" aria-label="Remove ' + escapeHtml(c.destination) + '">Remove</button></td>' +
        "</tr>"
      );
    }).join("");
    return rows;
  }

  /* A blocking window.confirm()/prompt() holds the main thread for the user's
     entire reading time. These are reached from a click handler, and INP runs
     from the click to the next paint after its handlers finish, so opening one
     inside that task charges the whole dwell to the interaction. Yield a frame
     first: the interaction finishes and paints, and the dialog opens in a later
     task where its duration belongs to nobody. */
  function yieldToPaint() {
    return new Promise(function (r) { requestAnimationFrame(function () { setTimeout(r, 0); }); });
  }

  async function deleteChannel(id) {
    var c = byId(channels, id), index = channels.indexOf(c);
    await yieldToPaint();
    if (!window.confirm("Remove " + c.destination + "? Alerts will no longer be sent there. " +
        "A rule that is sent nowhere else stays on, but you will not hear from it.")) return;
    var r = await api("/api/alerts/channels/" + encodeURIComponent(id), { method: "DELETE" });
    // Already gone (removed in another tab) is what was asked for.
    if (!r.success && r.error !== "channel_not_found") { toast(whyNot(r, "the channel", "removed"), "bad"); return; }
    await renderChannels();
    focusAfterRemoval("channel", index);
    toast(channelName(c.kind) + " channel removed.", "ok");
  }

  /* ---------- rule form ---------- */

  function showRuleForm(show) {
    $("#rule-form").style.display = show ? "" : "none";
    $("#rule-new-btn").textContent = show ? "Cancel" : "+ Add rule";
    sayField($("#rule-threshold"));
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

    // Channel checkboxes — fetch fresh so newly-added channels appear
    var rChans = await api("/api/alerts/channels");
    var chans = (rChans && rChans.success) ? rChans.channels : [];
    var box = $("#rule-channels");
    if (!(rChans && rChans.success)) {
      box.innerHTML = '<span role="status" style="color:var(--defi-text-dim);font-size:12px">Your delivery channels could not be loaded. Nothing was changed.</span>';
    } else if (!chans.length) {
      box.innerHTML = '<span style="color:var(--defi-text-dim);font-size:12px">Add a delivery channel above first.</span>';
    } else {
      box.innerHTML = chans.map(function (c, i) {
        var disabled = !c.is_verified;
        return (
          // A destination is shown as it was typed, and a long URL wraps.
          '<label style="display:inline-flex;align-items:center;gap:6px;font-size:13px;text-transform:none;letter-spacing:normal;overflow-wrap:anywhere;color:' +
          (disabled ? 'var(--defi-text-muted)' : 'var(--defi-text)') + '">' +
            '<input type="checkbox" data-channel-kind="' + c.kind + '" ' +
              (i === 0 && !disabled ? "checked" : "") + (disabled ? " disabled" : "") + ">" +
            '<span><span aria-hidden="true">' + channelIcon(c.kind) + "</span> " + escapeHtml(c.destination) +
            (disabled ? ' <span style="font-size:10px;color:var(--defi-warn)">(unverified)</span>' : "") +
          "</span></label>"
        );
      }).join("");
    }
    updateRuleThresholdHint();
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
      protocol_event:   { label: "Protocol slug", placeholder: "aave-v3" },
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
    sayField(field);
    window.DefiToast.hide();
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
    if (!channels.length) { toast("Pick at least one delivery channel.", "warn"); return; }

    // Build params using the names the evaluators actually read
    // (worker/lib/alerts.js PARAM_DEFAULTS). The previous names here — lt,
    // drop, gte, lt_usd — matched nothing, so every user-set threshold was
    // silently ignored and the evaluator defaults applied instead.
    var params = {};
    if (kind === "health_factor")     params = { threshold: limit, direction: "below" };
    else if (kind === "score_change") params = { delta: limit, direction: "down" };
    else if (kind === "liquidation_risk") params = { threshold: limit };
    else if (kind === "approval_change") params = {};
    else if (kind === "price") {
      var token = ($("#rule-token") && $("#rule-token").value.trim()) || "";
      if (!/^0x[0-9a-fA-F]{40}$/.test(token)) {
        toast("Price rules need the token's contract address (0x…).", "warn");
        return;
      }
      params = { token: token, chain: "ethereum", threshold: limit, direction: "below" };
    }
    else if (kind === "protocol_event") params = { protocol: threshold };

    var btn = $("#rule-form button[type=submit]");
    btn.disabled = true;
    var before = rules;
    var r = await api("/api/alerts/rules", {
      method: "POST",
      body: JSON.stringify({
        wallet_address: wallet, kind: kind, params: params,
        channels: channels, cooldown_secs: cooldown * 60,
      }),
    });
    if (!r.__status && await addedUnheard("rules", before, function (rl) {
      return rl.kind === kind && rl.wallet_address === wallet.toLowerCase();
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

  async function renderRules() {
    var r = await api("/api/alerts/rules");
    if (showLoadFailure("rules", r)) { rules = null; return; }
    var rows = rules = r.rules || [];
    var tbody = $("#rules-tbody");
    if (!rows.length) {
      $("#rules-empty").style.display = "";
      $("#rules-table").style.display = "none";
      tbody.innerHTML = "";
      return;
    }
    $("#rules-empty").style.display = "none";
    $("#rules-table").style.display = "";
    tbody.innerHTML = rows.map(function (rl) {
      var reading = describeReading(rl.kind, rl.last_value, rl.params);
      // A rule can be active, matching, and still silent because it is inside
      // its cooldown window. That is the state people read as "broken", so it
      // gets said outright rather than left to look like a rule not firing.
      var cooling = rl.is_cooling_down
        ? '<div style="margin-top:4px;font-size:11px;color:var(--defi-warn)">Cooling down' +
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
            (reading ? escapeHtml(reading) : "not evaluated yet") + "</td>" +
          '<td role="cell" data-label="Channels">' + escapeHtml((rl.channels || []).map(channelName).join(", ")) + "</td>" +
          '<td role="cell" data-label="Active"><label class="defi-switch"><input type="checkbox" role="switch" data-rule-toggle="' + escapeHtml(rl.id) + '" ' +
            'aria-label="Rule active: ' + name + '"' + (rl.is_active ? " checked" : "") + '><span aria-hidden="true"></span></label>' + cooling + "</td>" +
          '<td role="cell" data-label="Last fired" style="color:var(--defi-text-dim);font-size:12px">' + fmtDate(rl.last_fired_at) +
            // Separating "last fired" from "last reading" is the difference
            // between a rule that is quiet and a rule that is not running. The
            // time goes with the value, which stays when nothing could be read.
            (reading && rl.last_value.at ? '<div style="font-size:11px;color:var(--defi-text-muted);margin-top:3px">last reading ' +
            fmtDate(rl.last_value.at) + "</div>" : "") + "</td>" +
          '<td role="cell"><button type="button" class="defi-btn defi-btn--ghost" data-rule-del="' + escapeHtml(rl.id) + '" aria-label="Remove rule: ' + name + '">Remove</button></td>' +
        "</tr>"
      );
    }).join("");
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
      toast("Rule turned " + (on ? "on" : "off") + ": " + ruleName(rl) + ".", "ok", rl.id);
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

  async function deleteRule(id) {
    var rl = byId(rules, id), index = rules.indexOf(rl);
    await yieldToPaint();
    if (!window.confirm("Remove this rule? " + capitalise(ruleName(rl)) + ".")) return;
    var r = await api("/api/alerts/rules/" + encodeURIComponent(id), { method: "DELETE" });
    if (!r.success && r.error !== "rule_not_found") { toast(whyNot(r, "the rule", "removed"), "bad", id); return; }
    await renderRules();
    focusAfterRemoval("rule", index);
    toast("Rule removed: " + ruleName(rl) + ".", "ok", id);
  }

  /* ---------- deliveries ---------- */

  async function renderDeliveries() {
    var r = await api("/api/alerts/deliveries?limit=25");
    if (showLoadFailure("deliveries", r)) return;
    var rows = r.deliveries || [];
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
            '<div class="defi-alert-item__meta">' +
              fmtDate(d.fired_at) + " · " + escapeHtml(v.label) + (v.reason ? " · " + escapeHtml(v.reason) : "") +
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
      return;
    }
    signinReq.style.display = "none";
    if (s.tier === "free") {
      paywall.style.display = "";
      app.style.display = "none";
      return;
    }
    paywall.style.display = "none";
    app.style.display = "";
    // Hydrate everything
    renderChannels().then(renderRules).then(renderDeliveries);
  }

  /* ---------- wire up ---------- */

  document.addEventListener("DOMContentLoaded", function () {
    if (!window.DefiAuth) return;

    // Channel form
    $("#channel-new-btn").addEventListener("click", function () {
      showChannelForm($("#channel-form").style.display === "none");
    });
    $("#channel-cancel").addEventListener("click", function () { showChannelForm(false); });
    $("#channel-kind").addEventListener("change", updateChannelForm);
    $("#channel-form").addEventListener("submit", submitChannel);

    // Rule form
    $("#rule-new-btn").addEventListener("click", function () {
      showRuleForm($("#rule-form").style.display === "none");
    });
    $("#rule-cancel").addEventListener("click", function () { showRuleForm(false); });
    $("#rule-kind").addEventListener("change", function () { sayField($("#rule-threshold")); updateRuleThresholdHint(); });
    $("#rule-form").addEventListener("submit", submitRule);

    // Delegated row actions
    document.addEventListener("click", function (ev) {
      var del = ev.target.closest("[data-channel-del]");
      if (del) { deleteChannel(del.dataset.channelDel); return; }
      var rdel = ev.target.closest("[data-rule-del]");
      if (rdel) { deleteRule(rdel.dataset.ruleDel); return; }
      if (ev.target.closest("[data-webhook-secret-dismiss]")) {
        var host = $("#webhook-secret");
        // Clear the node as well as hiding it — the secret should not sit in
        // the DOM after the user says they have it.
        if (host) { host.innerHTML = ""; host.style.display = "none"; }
        $("#channel-new-btn").focus();
        return;
      }
      // One change of a switch at a time.
      if (ev.target.matches("[data-rule-toggle][aria-disabled]")) ev.preventDefault();
    });
    document.addEventListener("change", function (ev) {
      var t = ev.target.closest("[data-rule-toggle]");
      if (t) toggleRule(t);
    });
    $("#rule-threshold").addEventListener("input", function (ev) {
      if (ev.target.getAttribute("aria-invalid")) sayField(ev.target);
    });

    window.DefiAuth.subscribe(applyAuthState);
    window.DefiAuth.init().then(function () { applyAuthState(window.DefiAuth.snapshot()); });
  });
})();
