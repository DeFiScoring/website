/* DeFi Scoring – access-state.js
 *
 * One way to show why a request was refused (#223). Each typed reason renders
 * distinctly and inline, next to the feature that was refused, so the public
 * content around it stays visible. No modal, no countdown pressure, no
 * pre-ticked upgrade.
 *
 *   DefiAccess.reason(envelope)  → one of REASONS, or "unknown"
 *     envelope: { http, headers?, body: { error, ... } } or the body alone.
 *     The legacy 402 body { error: "upgrade_required" } from
 *     worker/lib/tiers.js requireTier() reads as tier_required.
 *   DefiAccess.html(envelope, { feature })  → HTML for the refusal.
 *   DefiAccess.REASONS
 *   DefiAccess.quota(q)  → { state, used, limit, remaining, reset_at }
 *     state: "unknown"      the count or the limit is missing or not a whole
 *                           number, or remaining disagrees with them: nothing
 *                           is claimed, and nothing is blocked on it (S06-054)
 *            "unlimited"    limit is null: the plan has no cap (tiers.js)
 *            "not_included" limit is 0: the plan does not include it
 *            "exhausted"    a confirmed count at or over a confirmed limit
 *            "available"    a confirmed count under a confirmed limit
 *   DefiAccess.quotaLine(q, noun)  → one-line HTML with data-quota-state
 *   DefiAccess.quotaRefusal(q, key, feature)  → refusal HTML, or "" unless the
 *     state is exhausted or not_included. Only those two disable an action.
 *
 * An unknown refusal is still a refusal: it renders as "not available" and
 * never as allowed. Fixtures: assets/fixtures/access/refusals.json. Tested in
 * test/access-classes.mjs and test/access-state-a11y.cjs.
 */
(function (root) {
  "use strict";
  var REASONS = ["sign_in_required", "tier_required", "quota_exhausted", "rate_limited", "subscription_lapsed", "billing_unavailable", "not_permitted"];
  // Legacy and per-feature error words that mean one of the typed reasons:
  // requireTier()'s upgrade_required; #226 limit_reached; #227 alert_limit_reached.
  // The worker's existing words (unchanged so older clients keep working):
  // watchlist_limit_reached, wallet_limit_reached and channel_limit_reached
  // (402 size limits), api_quota_exceeded (429 key budget) and
  // api_access_not_in_plan (402, no allowance on the plan).
  var ALIAS = { upgrade_required: "tier_required", limit_reached: "quota_exhausted", alert_limit_reached: "quota_exhausted",
    watchlist_limit_reached: "quota_exhausted", wallet_limit_reached: "quota_exhausted", channel_limit_reached: "quota_exhausted",
    api_quota_exceeded: "quota_exhausted", api_access_not_in_plan: "tier_required",
    // A signed-in account the server will not let do this (worker 403 "forbidden").
    forbidden: "not_permitted", role_required: "not_permitted" };
  // The quota a legacy limit word refers to, when its body does not name one.
  var LEGACY_KEY = { watchlist_limit_reached: "watchlist.size", wallet_limit_reached: "wallets.linked", alert_limit_reached: "alerts.rules",
    channel_limit_reached: "alerts.channels", api_quota_exceeded: "bulk_api.requests.day" };
  var TIER = { free: "Free", pro: "Pro", plus: "Plus", enterprise: "Enterprise" };
  var KEY = {
    "watchlist.size": "watched wallets", "wallets.linked": "linked wallets", "alerts.channels": "alert channels", "alerts.rules": "alert rules", "simulator.runs.day": "stress-lab runs a day",
    "bulk_api.requests.day": "API requests a day", "asset_watchlist.size": "assets on asset watchlists", "history.days": "days of history", "portfolio.imports": "portfolio imports", "saved_views.count": "saved views",
  };

  function esc(s) { return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }
  function bodyOf(e) { return (e && e.body) || e || {}; }
  function statusOf(e) { return e && (e.status != null ? e.status : e.__status); }
  function reason(e) {
    var b = bodyOf(e), r = b.error;
    // requireSession()'s 401 { error: "unauthorized" }: signing in is the remedy,
    // except when the server cannot issue sessions at all.
    if (r === "unauthorized") return b.reason === "session_hmac_key_unset" ? "unknown" : "sign_in_required";
    // A plan that ended keeps the older word in `error` and says why in `reason`.
    if (b.reason === "subscription_lapsed") return b.reason;
    r = ALIAS[r] || r;
    if (REASONS.indexOf(r) >= 0) return r;
    // The shared per-IP limiter answers 429 with a sentence, not a word.
    if (statusOf(e) === 429) return "rate_limited";
    return "unknown";
  }
  function tier(t) { return TIER[t] || t || "a paid"; }
  function when(iso) {
    if (!iso) return null;
    var d = new Date(iso);
    return isNaN(d) ? null : d.toISOString().slice(0, 16).replace("T", " ") + " UTC";
  }
  function retryAfter(e) {
    var b = bodyOf(e), h = (e && e.headers) || {};
    var s = b.retry_after_seconds != null ? b.retry_after_seconds : h["retry-after"];
    s = parseInt(s, 10);
    return isNaN(s) ? null : s;
  }

  // The sign-in link brings the reader back to this page (a saved view, a
  // filtered list) once signed in. Only this site's /account/ page gets a
  // next= added, and only when it has none; any other URL is used as given.
  // The account page decides which destinations it honours.
  function signInHref(u) {
    u = u || "/account/";
    try {
      var t = new URL(u, location.origin);
      if (t.origin !== location.origin || !/^\/account\/?$/.test(t.pathname) || t.searchParams.has("next") || /^\/account(\/|$)/.test(location.pathname)) return u;
      t.searchParams.set("next", location.pathname + location.search + location.hash);
      return t.pathname + t.search;
    } catch (_) { return u; }
  }

  // Each reason: label, what happened, what still works, and one next step.
  function parts(r, e, feature) {
    var b = bodyOf(e), f = feature || "This feature";
    switch (r) {
      case "sign_in_required":
        return { label: "Sign in to use this", text: "You need an account for " + f.charAt(0).toLowerCase() + f.slice(1) + ". A free account is enough.",
          rely: "Every published rating, figure and evidence item stays open without an account.",
          action: { label: "Sign in or create a free account", href: signInHref(b.sign_in_url) } };
      case "tier_required":
        return { label: b.required_tier ? tier(b.required_tier) + " plan feature" : "Not on your plan", text: b.required_tier ? f + " is included from the " + tier(b.required_tier) + " plan. Your plan: " + tier(b.current_tier || "free") + "."
            : f + " is not included on your plan." + ((b.current_tier || b.tier) ? " Your plan: " + tier(b.current_tier || b.tier) + "." : ""),
          rely: "Published ratings and evidence are the same on every plan; plans change personal features, history depth and request budgets.",
          action: { label: "Compare plans", href: b.pricing_url || b.upgrade_url || "/pricing/" } };
      case "quota_exhausted": {
        var used = b.used != null ? b.used : b.current, qk = b.quota_key || LEGACY_KEY[b.error];
        var resetAt = b.reset_at || (typeof b.retry_at === "number" ? new Date(b.retry_at).toISOString() : b.retry_at) || null;
        var at = when(resetAt), noun = KEY[qk] || qk || "";
        return { label: "Limit reached", text: (whole(used) && whole(b.limit) ? "You are using " + used + " of " + b.limit + " " + noun + " on your plan."
            : "You have reached the limit" + (noun ? " for " + noun : "") + " on your plan.") +
          (at ? " The allowance resets at " + at + "." : " This limit does not reset by itself; remove an item to add another."),
          rely: "Nothing you saved was removed.", action: { label: "Compare plans", href: "/pricing/" }, reset: resetAt };
      }
      case "rate_limited": {
        var s = retryAfter(e);
        return { label: "Too many requests", text: "Requests from this connection are paused for a moment." + (s != null ? " Try again in " + s + " second" + (s === 1 ? "" : "s") + "." : " Try again shortly."),
          rely: "Nothing is lost; the same page will load when you retry.", action: null, retry: s };
      }
      case "subscription_lapsed":
        return { label: "Subscription paused", text: "Your subscription is " + (b.subscription_status === "past_due" ? "past due" : "not active") + ". " + f + " is paused until it is active again.",
          rely: b.data_retained === false ? "" : "Your saved data is kept and comes back as it was when the subscription is active again.",
          action: { label: "Review billing", href: b.pricing_url || "/pricing/" } };
      case "billing_unavailable":
        return { label: "Plan check unavailable", text: "We could not confirm your plan just now, so paid features are paused rather than guessed.",
          rely: "Public research, ratings and exports are not affected.", action: null };
      case "not_permitted":
        return { label: "Not permitted", text: "Your account is signed in but is not allowed to use " + f.charAt(0).toLowerCase() + f.slice(1) + ". Signing in again or retrying will not change this.",
          rely: "Public research, ratings and evidence are not affected.", action: null };
      default:
        return { label: "Not available", text: f + " is not available right now.", rely: "Public research is not affected.", action: null };
    }
  }

  function html(e, opts) {
    var r = reason(e), p = parts(r, e, opts && opts.feature);
    return '<div class="defi-access" role="status" data-access-reason="' + esc(r) + '"' + (p.reset ? ' data-reset-at="' + esc(p.reset) + '"' : "") +
      (p.retry != null ? ' data-retry-after="' + esc(p.retry) + '"' : "") + ">" +
      '<p class="defi-access__label"><strong>' + esc(p.label) + "</strong></p>" +
      '<p class="defi-access__text">' + esc(p.text) + "</p>" +
      (p.rely ? '<p class="defi-access__rely">' + esc(p.rely) + "</p>" : "") +
      (p.action ? '<p class="defi-access__action"><a href="' + esc(p.action.href) + '">' + esc(p.action.label) + "</a></p>" : "") + "</div>";
  }

  function whole(n) { return typeof n === "number" && isFinite(n) && n >= 0 && Math.floor(n) === n; }

  // A quota snapshot from GET /api/quota or a feature list body. "Unknown" is
  // never shown as zero remaining, and zero remaining is never guessed.
  function quota(q) {
    var out = { state: "unknown", used: null, limit: null, remaining: null, reset_at: (q && q.reset_at) || null };
    if (!q || typeof q !== "object" || !("limit" in q)) return out;
    if (q.limit === null) { out.state = "unlimited"; out.used = whole(q.used) ? q.used : null; return out; }
    if (!whole(q.limit)) return out;
    if (q.limit === 0) { out.state = "not_included"; out.limit = 0; out.remaining = 0; return out; }
    if (!whole(q.used)) return out;
    var rem = Math.max(0, q.limit - q.used);
    if (q.remaining != null && q.remaining !== rem) return out;
    out.used = q.used; out.limit = q.limit; out.remaining = rem;
    out.state = rem === 0 ? "exhausted" : "available";
    return out;
  }

  function quotaLine(q, noun) {
    var v = quota(q), t;
    switch (v.state) {
      case "available": case "exhausted": t = v.used + " of " + v.limit + " " + noun + " · " + (v.remaining ? v.remaining + " left" : "none left"); break;
      case "unlimited": t = (v.used != null ? v.used + " " + noun + " · " : "") + "no limit on your plan"; break;
      case "not_included": t = "Not included on your plan"; break;
      default: t = "Allowance not confirmed just now. Nothing is blocked because of this; the limit is checked when you save.";
    }
    return '<p class="rs-sub" data-quota data-quota-state="' + v.state + '">' + esc(t) + "</p>";
  }

  function quotaRefusal(q, key, feature) {
    var v = quota(q);
    if (v.state === "exhausted") return html({ body: { error: "quota_exhausted", quota_key: key, used: v.used, limit: v.limit, reset_at: v.reset_at } }, { feature: feature });
    if (v.state === "not_included") return html({ body: { error: "tier_required", quota_key: key, limit: 0, current_tier: q.tier, required_tier: q.required_tier } }, { feature: feature });
    return "";
  }

  root.DefiAccess = { REASONS: REASONS, reason: reason, html: html, quota: quota, quotaLine: quotaLine, quotaRefusal: quotaRefusal };
})(typeof window !== "undefined" ? window : globalThis);
