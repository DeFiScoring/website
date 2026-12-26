/* ---------------------------------------------------------------------------
   The way back from Stripe to the dashboard: ?billing=success&tier=pro.
   Anyone can write such a link, and Stripe reports a payment to the Worker a
   moment after the person is back. So the plan is only called active when the
   account says so, and the address is never quoted. Messages go through
   DefiToast (toast.js), which is announced.
--------------------------------------------------------------------------- */
(function () {
  "use strict";

  var url = new URL(window.location.href);
  var status = url.searchParams.get("billing");
  if (status === null) return;
  var wanted = url.searchParams.get("tier");
  // Used once, so a reload or Back does not repeat the message.
  url.searchParams.delete("billing");
  url.searchParams.delete("tier");
  history.replaceState(null, "", url.pathname + url.search + url.hash);

  var PLANS = { pro: "Pro", plus: "Plus" };
  var WAIT_MS = [2000, 3000, 5000, 10000, 15000];   // between the questions

  // The plan that is paid for, "" while there is none, null without an answer.
  async function paidPlan() {
    var r;
    try { r = await window.DefiAuth.api("/api/auth/me"); } catch (e) { return null; }
    if (r.__status === 401) return "signed-out";
    var sub = r.success && r.subscription;
    if (!sub) return null;
    var plan = sub.status === "active" || sub.status === "trialing" ? sub.tier : "";
    if (!Object.hasOwn(PLANS, plan)) return "";
    return Object.hasOwn(PLANS, wanted) && plan !== wanted ? "" : plan;
  }

  async function confirmPlan() {
    for (var i = 0; ; i++) {
      var plan = await paidPlan();
      if (plan === "signed-out") {
        return window.DefiToast("Checkout finished. Sign in to see your plan.", "warn");
      }
      if (plan) {
        // The page was drawn with the old plan.
        await window.DefiAuth.refresh().catch(function () {});
        return window.DefiToast("Your " + PLANS[plan] + " plan is active.", "ok");
      }
      if (i === WAIT_MS.length) {
        return window.DefiToast((plan === null ? "We could not check whether your payment is confirmed." : "Your payment is still being confirmed.")
          + " Your new plan starts by itself once it is. To see your plan, open the Pricing page in a few minutes.", "warn");
      }
      if (i === 0) window.DefiToast("Checkout finished. Waiting for the payment to be confirmed…", "ok");
      await new Promise(function (done) { setTimeout(done, WAIT_MS[i]); });
    }
  }

  // auth.js comes after this file, and before this event.
  document.addEventListener("DOMContentLoaded", function () {
    if (status === "success") confirmPlan();
    else if (status === "cancelled") window.DefiToast("Checkout cancelled. You have not been charged.", "ok");
  });
})();
