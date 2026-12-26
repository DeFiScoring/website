/* ---------------------------------------------------------------------------
   Pricing page wiring.
   - Reads the signed-in person's plan from /api/auth/me and shows it in the
     pill at the top and on the matching card.
   - Without a paid plan, "Upgrade to Pro/Plus" → POST /api/billing/checkout,
     then the Stripe Checkout page it returns.
   - With a paid plan, every change goes to the Stripe billing portal. A second
     checkout would start a second subscription next to the first.
   - ?checkout=pro|plus is the way back from signing in on /account/: it carries
     on with the checkout the person had chosen. From any other link it asks.
   - ?billing=cancelled|success is the way back from Stripe.
   - Free tier "Get started" → /dashboard/.
--------------------------------------------------------------------------- */
(function () {
  "use strict";

  // "" is the same origin, not "unset" — see the note in community-votes.js.
  // This used to warn on every page load once worker_url became empty.
  var WORKER = (window.DEFI_RISK_WORKER_URL ?? "").replace(/\/$/, "");
  var LABELS = { free: "Free", pro: "Pro", plus: "Plus", enterprise: "Enterprise" };
  var RANK = ["free", "pro", "plus", "enterprise"];

  // What /api/auth/me said. state: "in", "out" (it answered 401) or "unknown"
  // (no usable answer). Unknown is never shown as signed out or as Free.
  var account = { state: "unknown" };

  /* ---------- helpers ---------- */

  function $(sel, root) { return (root || document).querySelector(sel); }
  function $$(sel, root) { return Array.from((root || document).querySelectorAll(sel)); }

  function api(path, opts) {
    opts = opts || {};
    return fetch(WORKER + path, Object.assign({
      credentials: "include",
      headers: Object.assign(
        { "content-type": "application/json" },
        opts.headers || {}
      ),
    }, opts)).then(function (r) {
      return r.json().then(function (j) { j.__status = r.status; return j; }).catch(function () {
        return { success: false, error: "non_json_response", __status: r.status };
      });
    });
  }

  // parts: strings and nodes. Text is only ever added as text.
  function element(tag, className, parts) {
    var el = document.createElement(tag);
    if (className) el.className = className;
    el.append.apply(el, parts || []);
    return el;
  }

  function button(className, parts, action, tier) {
    var el = element("button", className, parts);
    el.type = "button";
    if (action) el.dataset.prAction = action;
    if (tier) el.dataset.prTier = tier;
    return el;
  }

  // The page gives the sales address in its questions, and only there.
  function salesLink() {
    var written = $('a[href^="mailto:sales@"]');
    if (!written) return "our sales team";
    var a = written.cloneNode();
    a.textContent = a.href.slice("mailto:".length);
    return a;
  }

  function planButton(tier) {
    return $$('.pr-tier[data-tier="' + tier + '"] .pr-cta').filter(function (b) { return !b.hidden; })[0];
  }

  function signInUrl(tier) {
    return "/account/?next=" + encodeURIComponent("/pricing/" + (tier ? "?checkout=" + tier : ""));
  }

  // Anyone can write a link with ?checkout=, so a checkout goes on by itself only
  // in the tab that this page sent to sign in, and for the plan chosen here. The
  // note is read once. A browser that refuses to store it is asked like any other.
  var CHOSEN = "defi.pricing.checkout";
  function noteChoice(tier) {
    try { if (tier) sessionStorage.setItem(CHOSEN, tier); } catch (_) { /* the page will ask */ }
  }
  function takeChoice() {
    try {
      var tier = sessionStorage.getItem(CHOSEN);
      sessionStorage.removeItem(CHOSEN);
      return tier;
    } catch (_) { return null; }
  }

  /* ---------- messages ---------- */

  var toastTimer = 0;

  function closeToast() {
    clearTimeout(toastTimer);
    $$(".pr-toast").forEach(function (el) { el.remove(); });
  }

  // kind: "note" and "ok" leave by themselves unless the keyboard is in them;
  // "warn" and "bad" (it failed) ask the person to do something and stay.
  // from: the control that led to it, where focus goes back to.
  function toast(parts, kind, from, next) {
    closeToast();
    var el = element("div", "pr-toast pr-toast--" + kind, [element("p", "", parts)]);
    function leave(then) {
      closeToast();
      if (from && from.isConnected) from.focus({ preventScroll: true });
      if (then) then();
    }
    var close = button("pr-toast__close", ["×"]);
    close.setAttribute("aria-label", "Close this message");
    close.addEventListener("click", function () { leave(); });
    el.append(close);
    if (next) {
      var go = button("pr-cta pr-cta--ghost", [next.label]);
      go.addEventListener("click", function () { leave(next.run); });
      el.append(go);
    }
    document.getElementById(kind === "bad" ? "pr-toast-alert" : "pr-toast-status").append(el);
    if (kind === "note" || kind === "ok") toastTimer = setTimeout(function () {
      if (!el.contains(document.activeElement)) closeToast();
    }, 8000);
  }

  // The message above the plans, for something decided when the page opened.
  // next: the button or link in it. Without parts the message goes away.
  function notice(parts, next) {
    var box = document.getElementById("pr-notice");
    var focused = box.contains(document.activeElement);
    var el = parts && element("div", "pr-notice", [element("p", "", parts)].concat(next || []));
    box.replaceChildren.apply(box, el ? [el] : []);
    // The button the person pressed is gone, so the focus moves on.
    if (focused && el) el.tabIndex = -1;
    if (focused && (next || el)) (next || el).focus({ preventScroll: true });
  }

  /* ---------- current plan ---------- */

  function readAccount(r) {
    if (r.__status === 401) return { state: "out" };
    var sub = r.success && r.subscription;
    if (!sub || RANK.indexOf(sub.tier) < 0) return { state: "unknown" };
    var unpaid = sub.status === "incomplete" && sub.tier !== "free";
    var overdue = sub.status === "past_due";
    return {
      state: "in",
      tier: sub.tier,
      unpaid: unpaid,   // recorded, but not or no longer paid for
      overdue: overdue,
      // Overdue counts on the Free plan too: Stripe still has the subscription.
      billed: overdue || (sub.tier !== "free" && !unpaid),
      ends: sub.tier !== "free" && sub.cancel_at_period_end ? sub.current_period_end || true : null,
    };
  }

  function showPill() {
    var pill = document.getElementById("pr-current-plan");
    var plan = element("strong", "", [LABELS[account.tier]]);
    var text = ["You're on the ", plan, " plan."];
    var next = button("", ["Manage subscription"], "portal");
    if (account.unpaid) {
      text = ["The payment for your ", plan, " plan is not complete."];
    } else if (account.overdue) {
      text.push(" Your last payment did not go through.");
      next.textContent = "Update payment";
    } else if (account.ends) {
      if (account.ends !== true) {
        text[2] = " plan until " + new Date(account.ends).toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" }) + ".";
      }
      text.push(" It will not renew.");
    } else if (!account.billed) {
      // Free has no Stripe customer, so there is no portal to open for it.
      next = element("a", "", ["Upgrade for alerts and more wallets"]);
      next.href = "#plan-pro";
    }
    pill.classList.toggle("pr-current-plan--warn", account.unpaid || account.overdue);
    pill.replaceChildren.apply(pill, text.concat(" ", next));
    pill.hidden = false;
  }

  function showCards() {
    $$(".pr-tier[data-tier]").forEach(function (card) {
      var tier = card.dataset.tier;
      $$(".pr-tier__mine", card).forEach(function (el) { el.remove(); });
      var written = $(".pr-cta", card);   // what the page offers without a plan
      var mine = null;
      if (tier === account.tier && !account.unpaid) {
        mine = element("p", "pr-tier__current pr-tier__mine", ["Current plan"]);
      } else if (account.billed && tier !== "enterprise") {
        var up = RANK.indexOf(tier) > RANK.indexOf(account.tier);
        mine = button("pr-cta pr-tier__mine pr-cta--" + (up ? "primary" : "ghost"),
          ["Change plan", element("span", "ds-visually-hidden", [" to " + LABELS[tier]])], "portal", tier);
      }
      if (mine) {
        written.before(mine);
        if (document.activeElement === written && tier !== "enterprise") {
          if (mine.tagName === "P") mine.tabIndex = -1;
          mine.focus({ preventScroll: true });
        }
      }
      // Enterprise is sold by contract: its contact link always stays.
      written.hidden = !!mine && tier !== "enterprise";
    });
  }

  var shown = "";
  function showAccount() {
    // A running request owns its button; release() calls this again.
    if (busy || account.state === "unknown" || JSON.stringify(account) === shown) return;
    shown = JSON.stringify(account);
    if (account.state === "in") showPill();
    else document.getElementById("pr-current-plan").hidden = true;
    showCards();
  }

  function loadAccount() {
    return api("/api/auth/me").then(readAccount).catch(function () {
      return { state: "unknown" };
    }).then(function (a) {
      account = a;
      showAccount();
      return a;
    });
  }

  /* ---------- checkout and billing portal ---------- */

  // One request at a time, so a second click cannot open a second checkout.
  // The control stays focusable and gets back exactly the label it had.
  var busy = null;

  function hold(control) {
    var label = Array.from(control.childNodes);
    control.textContent = "Opening…";
    control.setAttribute("aria-disabled", "true");
    busy = function () {
      control.replaceChildren.apply(control, label);
      control.removeAttribute("aria-disabled");
    };
  }

  function release() {
    if (busy) busy();
    busy = null;
    showAccount();
  }

  function goToSignIn(tier, from) {
    toast(["Sign in to continue. We will bring you back to " + (tier ? LABELS[tier] + " checkout." : "this page.")], "note", from);
    setTimeout(function () { noteChoice(tier); window.location.href = signInUrl(tier); }, 1500);
  }

  // onReturn: started by ?checkout= and not by a click. A signed-out answer is
  // then said on this page: sending the person to /account/ again could make
  // the two pages loop.
  function startCheckout(tier, control, onReturn) {
    if (busy || !control) return;
    var name = LABELS[tier];
    closeToast();
    hold(control);
    if (onReturn) notice(["Opening " + name + " checkout…"]);

    function failed(parts, retry) {
      release();
      if (onReturn) notice(null, control);
      toast(parts, "bad", control, retry && {
        label: "Try again", run: function () { startCheckout(tier, planButton(tier)); },
      });
    }

    api("/api/billing/checkout", {
      method: "POST",
      body: JSON.stringify({ tier: tier }),
    }).then(function (r) {
      if (r.success && r.url) {
        window.location.href = r.url;
        return;
      }
      if (r.__status === 401) {
        if (!onReturn) return goToSignIn(tier, control);
        account = { state: "out" };   // the session ended after the plan was read
        release();
        return askToSignIn(tier);
      }
      console.warn("[pricing] checkout refused:", r.__status, r.error);
      if (r.error === "already_subscribed") {
        // The plan on this page is out of date, for example bought in another
        // tab. Read it again, so that the page and the message agree.
        loadAccount().then(function () {
          release();
          notice(null);
          openPortal(planButton(tier) || $("#pr-current-plan button") || control, tier, true);
        });
      } else if (r.error === "stripe_not_configured" || r.error === "invalid_or_unconfigured_tier") {
        failed(["Online checkout for " + name + " is not available right now. You have not been charged. To start the plan, email ", salesLink(), "."]);
      } else {
        failed(["Checkout did not open. You have not been charged. Try again, or email ", salesLink(), " for help."], true);
      }
    }).catch(function (e) {
      console.warn("[pricing] checkout failed:", e);
      failed(["We could not reach the server, so checkout did not open. You have not been charged. Check your connection and try again."], true);
    });
  }

  // hasPlan: the server refused a checkout because Stripe already bills this
  // account, so the portal opens instead and the page says why.
  function openPortal(control, tier, hasPlan) {
    if (busy) return;
    closeToast();
    hold(control);
    if (hasPlan) toast(["You already have a subscription. Opening the billing portal, where you can change it. You have not been charged."], "note", control);

    function failed(parts, retry) {
      release();
      // The person asked for a checkout, so say first why this is about a portal.
      if (hasPlan) parts.unshift("You already have a subscription, so no new checkout was started. ");
      toast(parts, "bad", control, retry && {
        label: "Try again", run: function () { openPortal(control, tier, hasPlan); },
      });
    }

    api("/api/billing/portal", { method: "POST", body: JSON.stringify({ return_to: "pricing" }) }).then(function (r) {
      if (r.success && r.url) {
        window.location.href = r.url;
        return;
      }
      if (r.__status === 401) return goToSignIn(null, control);
      console.warn("[pricing] billing portal refused:", r.__status, r.error);
      if ((r.error === "no_billing_account" || r.error === "no_stripe_customer") && !hasPlan) {
        release();
        noBilling(control, tier);
      } else if (r.error === "stripe_not_configured") {
        failed(["The billing portal is not available right now. Nothing was changed. For help with your plan, email ", salesLink(), "."]);
      } else {
        failed(["The billing portal did not open. Nothing was changed. Try again, or email ", salesLink(), " for help."], true);
      }
    }).catch(function (e) {
      console.warn("[pricing] billing portal failed:", e);
      failed(["We could not reach the server, so the billing portal did not open. Nothing was changed. Check your connection and try again."], true);
    });
  }

  // A plan our team set up by hand has no Stripe customer. A checkout for a
  // higher plan is possible then, but it costs money, so it needs its own click.
  function noBilling(control, tier) {
    var up = (tier === "pro" || tier === "plus") && RANK.indexOf(tier) > RANK.indexOf(account.tier);
    toast(["Your " + (LABELS[account.tier] || "current") + " plan was not bought online, so there is no billing to manage here. Nothing was changed. " +
      (up ? "To move to " + LABELS[tier] + ", start its checkout or email " : "To change your plan, email "), salesLink(), "."],
    "warn", control, up && {
      label: "Start " + LABELS[tier] + " checkout", run: function () { startCheckout(tier, planButton(tier)); },
    });
  }

  /* ---------- coming back from sign-in or from Stripe ---------- */

  function askToSignIn(tier) {
    var link = element("a", "pr-cta pr-cta--primary", ["Sign in"]);
    link.href = signInUrl(tier);
    link.addEventListener("click", function () { noteChoice(tier); });
    notice(["You are not signed in. Sign in to continue to " + LABELS[tier] + " checkout."], link);
  }

  var pending = null;   // the plan whose checkout waits for the account answer

  // chosen: the person asked for this plan here, before signing in.
  function continueCheckout(tier, chosen) {
    var name = LABELS[tier];
    pending = tier;
    notice([chosen ? "Checking your account before " + name + " checkout opens…" : "Checking your account…"]);
    loadAccount().then(function (a) {
      if (pending !== tier) return notice(null);   // another choice was made meanwhile
      pending = null;
      if (a.state === "out") return askToSignIn(tier);
      if (a.state === "unknown") {
        var again = button("pr-cta pr-cta--ghost", ["Try again"]);
        again.addEventListener("click", function () { continueCheckout(tier, chosen); });
        return notice(["We could not check your account, so checkout did not open. You have not been charged."], again);
      }
      if (!a.billed && !chosen) {
        var go = button("pr-cta pr-cta--primary", ["Continue to " + name + " checkout"]);
        go.addEventListener("click", function () { startCheckout(tier, planButton(tier), true); });
        return notice(["You can start the " + name + " plan now. You are not charged before you confirm the payment at Stripe."], go);
      }
      if (!a.billed) return startCheckout(tier, planButton(tier), true);
      if (a.overdue) {
        return notice(["Your last payment did not go through, so no new checkout was started. Update your payment in the billing portal first."],
          button("pr-cta pr-cta--primary", ["Update payment"], "portal", tier));
      }
      notice(a.tier === tier
        ? ["You already have the " + name + " plan, so no new checkout was started."]
        : ["You already have the " + LABELS[a.tier] + " plan, so no new checkout was started. You can change your plan in the billing portal."],
      button("pr-cta pr-cta--primary", [a.tier === tier ? "Manage subscription" : "Change plan"], "portal", tier));
    });
  }

  // Both parameters are used once and leave the address at once, so a reload or
  // Back from Stripe never repeats the message or starts another checkout.
  function takeReturnState() {
    var url = new URL(window.location.href);
    var state = { billing: url.searchParams.get("billing"), checkout: url.searchParams.get("checkout"), chosen: takeChoice() };
    if (state.billing !== null || state.checkout !== null) {
      url.searchParams.delete("billing");
      url.searchParams.delete("checkout");
      history.replaceState(null, "", url.pathname + url.search + url.hash);
    }
    return state;
  }

  /* ---------- wire up ---------- */

  document.addEventListener("click", function (ev) {
    var t = ev.target.closest("[data-pr-action]");
    if (!t) return;
    pending = null;
    var tier = t.dataset.prTier;
    if (t.dataset.prAction === "dashboard") window.location.href = "/dashboard/";
    else if (t.dataset.prAction === "portal") openPortal(t, tier);
    else if (t.dataset.prAction === "checkout" && (tier === "pro" || tier === "plus")) startCheckout(tier, t);
  });

  // Back from Stripe or /account/ can restore the page as it was left, with a
  // button still saying "Opening…" and a plan that may have changed since.
  window.addEventListener("pageshow", function (ev) {
    if (!ev.persisted) return;
    pending = null;
    takeChoice();
    closeToast();
    notice(null);
    release();
    loadAccount();
  });

  var back = takeReturnState();
  if (back.billing === "cancelled") {
    toast(["Checkout cancelled. You have not been charged."], "note");
  } else if (back.billing === "success") {
    // Only Stripe's webhook changes the plan, so this does not claim that the
    // payment has arrived.
    toast(["Checkout finished. Your new plan starts once the payment is confirmed. Reload this page to see it."], "ok");
  }
  if (back.billing === null && (back.checkout === "pro" || back.checkout === "plus")) continueCheckout(back.checkout, back.chosen === back.checkout);
  else loadAccount();
})();
