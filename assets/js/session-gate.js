/* ---------------------------------------------------------------------------
   What a dashboard page says before it knows who is there, and when nobody is.
   ---------------------------------------------------------------------------
   Shows the one part of _includes/dashboard/signed-out.html that is true now,
   and in the top bar the two states wallet-picker.js has no answer for: the
   session is still being checked, or the check itself failed. A failed check is
   not "signed out": the wallet of the last visit stays, and can be tried again.

   [data-gate-when="a b"]     shown in state a or b (checking, signed-out,
                              none-linked, unreadable)
   [data-signed-in-only]      taken away when nobody is signed in
   [data-session-unknown]     keeps its room and is not seen until the first answer
--------------------------------------------------------------------------- */
(function () {
  "use strict";

  function $(s) { return document.querySelector(s); }
  function each(s, fn) { Array.prototype.forEach.call(document.querySelectorAll(s), fn); }

  // In the words of DefiWallet.pageWallet(). A browser wallet alone signs
  // nobody in, so what counts here is the session.
  function stateNow() {
    var s = window.DefiAuth ? window.DefiAuth.snapshot() : null;
    if (!s) return "unreadable";
    if (s.sessionExpired || (s.ready && !s.isSignedIn && !s.error)) return "signed-out";
    var page = window.DefiWallet && window.DefiWallet.pageWallet ? window.DefiWallet.pageWallet() : { status: "checking" };
    return s.isSignedIn ? page.status : s.ready || page.status === "unreadable" ? "unreadable" : "checking";
  }

  function show() {
    var state = stateNow(), s = window.DefiAuth ? window.DefiAuth.snapshot() : {};
    var here = "/account/?next=" + encodeURIComponent(location.pathname + location.search + location.hash);
    // With a wallet the page's own script takes the block away. Until it does,
    // the block shows that the page is loading.
    var part = state === "wallet" ? "checking" : state;
    each("[data-gate-when]", function (el) { el.hidden = el.dataset.gateWhen.split(" ").indexOf(part) < 0; });
    each("[data-gate-signin]", function (a) { a.href = here; });
    var sample = $("[data-gate-sample]");
    if (sample && !sample.innerHTML && window.DefiCredential) sample.innerHTML = window.DefiCredential.gaugeHtml(742);
    if (state === "checking") return;

    if (!s.sessionExpired) each("[data-signed-in-only]", function (el) { el.hidden = !s.isSignedIn; });
    each("[data-session-unknown]", function (el) { el.removeAttribute("data-session-unknown"); });
    var scan = $("#defi-scan-btn");
    if (scan) scan.hidden = !s.isSignedIn && !s.sessionExpired;
    if (state === "unreadable" && !s.isSignedIn) sayUnchecked();
  }

  function sayUnchecked() {
    var status = $("#defi-wallet-status"), connect = $("#defi-connect-btn");
    if (status) {
      status.hidden = false;
      status.textContent = "Sign-in not checked";
      status.className = "defi-wallet-status defi-wallet-status--disconnected";
      status.title = "We could not find out whether you are signed in.";
    }
    if (connect) {
      connect.hidden = connect.disabled = false;
      connect.textContent = "Try again";
      connect.dataset.action = "recheck";
    }
  }

  var asking = false;
  async function recheck(button) {
    if (asking) return;
    if (!window.DefiAuth) { location.reload(); return; }
    asking = true;
    button.textContent = "Checking\u2026";
    button.setAttribute("aria-disabled", "true");
    try { await window.DefiAuth.refresh(); } catch (e) { console.warn("[dashboard] session not checked:", e); }
    asking = false;
    button.removeAttribute("aria-disabled");
    if (button.textContent === "Checking\u2026") button.textContent = "Try again";
    if (stateNow() === "unreadable") window.DefiToast("Your sign-in still could not be checked. Try again in a few minutes.", "bad");
    else {
      if ($("#defi-wallet-status")) $("#defi-wallet-status").title = window.DefiState && window.DefiState.wallet || "";
      // The button went away with the block it was in.
      if (!button.getClientRects().length && $("#defi-main")) $("#defi-main").focus({ preventScroll: true });
    }
  }

  document.addEventListener("click", function (ev) {
    var button = ev.target.closest('[data-gate-retry], #defi-connect-btn[data-action="recheck"]');
    if (button) recheck(button);
  });
  window.addEventListener("defi:session-expired", show);
  document.addEventListener("DOMContentLoaded", function () {
    // Every answer about the session, and none after a while (wallet-connect.js).
    if (window.DefiAuth) window.DefiAuth.subscribe(show);
    if (window.DefiWallet && window.DefiWallet.onPageWallet) window.DefiWallet.onPageWallet(show);
    else show();
  });
})();
