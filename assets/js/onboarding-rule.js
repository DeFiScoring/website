/* DeFiScoring – what "Create rule" does in step 3 of the first-run tour. Few page
 * views open that step, so onboarding.js loads this file with it, and only for
 * plans with alerts.
 *   window.DefiTourRule(button, tour)
 * `tour` is what this uses of the tour: api(path, options), finish(status),
 * step(number) and made(), for when the rule is there.
 */
(function () {
  "use strict";

  var tour;

  // The alert settings of this account. Never rejects: no answer is __status 0.
  function alertSettings(path, body) {
    return tour.api("/api/alerts/" + path, body && { method: "POST", body: JSON.stringify(body) })
      .catch(function () { return { success: false, error: "no_answer", __status: 0 }; });
  }

  // Refusals that have a reason of their own. DefiToast.whyNot() has the rest.
  var NO_RULE = {
    channel_limit_reached: "Your plan has no room for another delivery channel, so no rule was made. Remove one on the Alerts page first.",
    alert_limit_reached: "Your plan has no room for another alert rule, so none was made. Remove one on the Alerts page first.",
    upgrade_required: "Your plan no longer includes alerts, so no rule was made.",
    email_unavailable: "We can't send email right now, so no rule was made. Try again later.",
    wallet_not_linked_to_user: "This wallet is no longer linked to your account, so no rule was made. Link it again first.",
  };
  function noRule(r, what, done) { return { text: NO_RULE[r.error] || window.DefiToast.whyNot(r, what, done), tone: "bad" }; }

  var RULE = { kind: "health_factor", params: { threshold: 1.3, direction: "below" }, channels: ["email"], cooldown_secs: 3600 };
  // Whether this account has that rule already: from an earlier visit to this
  // step, or because only the answer to an earlier try got lost. With a second
  // one each message would come twice. No answer counts as no.
  async function haveRule(wallet) {
    var r = await alertSettings("rules");
    return !!r.success && (r.rules || []).some(function (rl) {
      return rl.is_active && rl.kind === RULE.kind && rl.wallet_address === wallet.toLowerCase() && rl.channels.indexOf("email") >= 0 &&
        rl.params.threshold === RULE.params.threshold && rl.params.direction === RULE.params.direction;
    });
  }

  // Mail goes to a confirmed address only (handlers/cron.js). Without one the
  // rule could not reach anyone, so none is made. The address this account signs
  // in with is confirmed as soon as it is added: `address` is that one, once the
  // person has chosen it. Returns what to say, and what comes next: `offer`, an
  // address to choose, or `made`.
  async function makeSuggestedRule(address) {
    var chans = await alertSettings("channels");
    if (chans.__status === 401) return noRule(chans, "the rule", "made");
    if (!chans.success) return { text: "Your alert settings could not be read, so no rule was made. Try again, or make it on the Alerts page.", tone: "warn" };
    var emails = (chans.channels || []).filter(function (c) { return c.kind === "email"; });
    var confirmed = emails.filter(function (c) { return c.is_verified; });
    if (!confirmed.length && address) {
      var added = await alertSettings("channels", { kind: "email", destination: address });
      return added.success ? makeSuggestedRule() : noRule(added, "your email address", "added");
    }
    if (!confirmed.length) {
      var own = chans.sign_in_email;
      return { tone: "warn", offer: own, text: (emails.length ? "Your alert email address is not confirmed yet, so no rule was made. " : "There is no email address for alerts yet, so no rule was made. ") +
        (own ? "We can use the one you sign in with, or you can " + (emails.length ? "confirm yours" : "add another") + " on the Alerts page."
          : emails.length ? "Confirm it on the Alerts page, then make the rule there."
          : "Add one on the Alerts page and confirm it with the code we send. Then make the rule there.") };
    }
    var wallet = window.DefiAuth.snapshot().primaryWallet;
    if (!await haveRule(wallet)) {
      var r = await alertSettings("rules", Object.assign({ wallet_address: wallet }, RULE));
      if (!r.success && !(r.error === "no_answer" && await haveRule(wallet))) return noRule(r, "the rule", "made");
    }
    return { made: true, tone: "good", text: "✓ Rule active. Rules are evaluated on a 5-minute schedule, and we'll email " +
      (confirmed.length === 1 ? confirmed[0].destination : "you") + " when this one sees a health factor below 1.3." };
  }

  // Shows a message under the suggested rule, with the Alerts page as a link.
  function sayRule(text, tone) {
    var said = document.createElement("span"), parts = text.split("Alerts page");
    said.style.color = "var(--defi-" + tone + ")";
    said.textContent = parts[0];
    if (parts.length > 1) {
      var link = document.createElement("a");
      link.href = "/dashboard/alerts/";
      link.style.color = "var(--defi-accent)";
      link.textContent = "Alerts page";
      // The tour opens on every dashboard page until it is over. It must not
      // cover the page it sends someone to.
      link.addEventListener("click", function () { tour.finish("complete"); });
      said.append(link, parts[1]);
    }
    document.getElementById("ob-alert-result").replaceChildren(said);
  }

  async function createSuggestedRule(btn, address) {
    if (btn.getAttribute("aria-busy")) return;
    var label = btn.textContent, said = document.querySelector("#ob-alert-result > *");
    // The last answer goes, so that the same one is announced again. It keeps
    // its room, and so does a label of several lines, or the dialog would jump.
    if (said) said.style.visibility = "hidden";
    btn.style.minHeight = btn.getBoundingClientRect().height + "px"; // offsetHeight is rounded
    btn.setAttribute("aria-busy", "true"); // not disabled: disabling would drop keyboard focus
    btn.textContent = "Creating…";
    var result = await makeSuggestedRule(address);
    // The tour can be open over the Alerts page itself.
    if (address || result.made) document.dispatchEvent(new CustomEvent("defi:alerts-changed"));
    if (!btn.isConnected) return; // another step is open by now
    if (result.made) tour.made();
    btn.removeAttribute("aria-busy");
    btn.textContent = label;
    btn.style.minHeight = "";
    sayRule(result.text, result.tone);
    if (!result.offer && !result.made) {
      btn.scrollIntoView({ block: "center" }); // the message can push it out of a low dialog
      return;
    }

    // One button takes the place of the last one, and the focus.
    btn.remove();
    var next = document.createElement("button"), actions = document.querySelector("#defi-ob-body .defi-ob__actions");
    next.type = "button";
    next.className = "defi-btn defi-btn--primary";
    if (result.made) {
      next.textContent = "Next →";
      actions.replaceChildren(next);
    } else {
      next.classList.add("defi-ob__offer");
      next.textContent = "Send alerts to " + result.offer;
      actions.before(next);
    }
    next.addEventListener("click", function (ev) {
      // It can come up under the pointer: a double click on the button before
      // it must not press this one too.
      if (ev.detail > 1) return;
      if (result.made) tour.step(4);
      else createSuggestedRule(next, result.offer);
    });
    next.focus();
  }

  window.DefiTourRule = function (btn, from) { tour = from; createSuggestedRule(btn); };
})();
