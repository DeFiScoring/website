/* Account entry for SIWE, Google, and single-use email codes. */
(function () {
  "use strict";

  var auth = window.DefiAuth;
  var byId = function (id) { return document.getElementById(id); };
  var methods = byId("account-methods");
  var google = byId("account-google");
  var wallet = byId("account-wallet");
  var start = byId("account-email-start");
  var verify = byId("account-email-verify");
  var email = byId("account-email");
  var code = byId("account-code");
  var status = byId("account-status");
  var error = byId("account-error");
  var query = new URLSearchParams(location.search);
  var googleResult = query.get("signin");
  var returnKey = "defi.account.googleReturn";
  var challengeId = null;
  var emailAvailable = false;
  var available = {};
  var signedIn = false;
  var ended = false; // the session ended while this page was open (#1043)
  var REMOVABLE = ["google", "email"];

  // Accept only app pages. In particular an auth redirect may never land on
  // an API endpoint, an external URL or a protocol-relative URL.
  function appDestination(path) {
    if (!path || path[0] !== "/" || path[1] === "/") return null;
    try {
      var target = new URL(path, location.origin);
      if (target.origin !== location.origin || !/^\/(dashboard|account|pricing|research)(\/|$)/.test(target.pathname)) return null;
      if (target.pathname === "/account" || target.pathname === "/account/") return null;
      return target.pathname + target.search + target.hash;
    } catch (_) { return null; }
  }

  var destination = appDestination(query.get("next"));
  if (query.has("signin") || query.has("auth_error")) {
    try {
      destination = appDestination(sessionStorage.getItem(returnKey)) || destination;
      sessionStorage.removeItem(returnKey);
    } catch (_) { /* Use the default Google sign-in destination if storage is unavailable. */ }
    if (!destination && googleResult === "google") destination = "/dashboard/";
    history.replaceState(null, "", location.pathname);
  }

  // The pricing page sends people here to sign in before a checkout. Say that
  // it goes on afterwards, for the two plans that have one.
  var comeBack = new URL(destination || "/", location.origin);
  var checkout = comeBack.pathname === "/pricing/" ? comeBack.searchParams.get("checkout") : null;
  var plan = checkout === "pro" ? "Pro" : checkout === "plus" ? "Plus" : null;
  if (plan) byId("account-return").textContent = "After you sign in you will return to checkout for " + plan + ".";

  async function showSession(session) {
    ended = Boolean(session.isSignedIn && session.sessionExpired);
    signedIn = session.isSignedIn && !ended;
    byId("account-return").hidden = signedIn || !plan;
    byId("account-title").textContent = signedIn ? "Your account" : "Sign in to your account";
    byId("account-session").hidden = !signedIn;
    // Do not offer an already-linked method until its state is known.
    methods.hidden = true;
    status.textContent = signedIn ? "You are signed in."
      : ended ? "Your session has ended. Nothing you saved was deleted. Sign in again to carry on."
      : "Choose a sign-in method. Use the same method each time, or link another from your account.";
    var linked = {};
    var summary = byId("account-linked");
    REMOVABLE.forEach(function (p) { byId("account-remove-" + p).hidden = true; });
    if (signedIn) {
      linked = await auth.identityMethods().catch(function () { return {}; });
      if (linked.__status === 401) return showEnded();
      if (!linked.success) {
        summary.textContent = "Sign-in methods could not be loaded. Reload to try again.";
        return;
      }
      var labels = [linked.wallet && "crypto wallet", linked.google && "Google", linked.email && "email"].filter(Boolean);
      summary.textContent = "Linked sign-in methods: " + labels.join(", ") + ".";
      // The last method cannot be removed; the server refuses it as well.
      REMOVABLE.forEach(function (p) { byId("account-remove-" + p).hidden = !linked[p] || labels.length < 2; });
    }
    verify.querySelector("button").textContent = signedIn ? "Verify and link email" : "Verify and sign in";
    wallet.hidden = signedIn && linked.wallet;
    byId("account-wallet-note").hidden = wallet.hidden;
    wallet.textContent = signedIn ? "Link a crypto wallet" : "Sign in with a crypto wallet";
    google.hidden = signedIn && linked.google;
    google.disabled = available.google !== true;
    google.textContent = signedIn ? "Link a Google account" : "Continue with Google";
    emailAvailable = available.email === true && !linked.email;
    resetEmail();
    var missing = [!linked.google && google.disabled && "Google", !linked.email && available.email !== true && "email"].filter(Boolean);
    byId("account-availability").textContent = missing.length ? missing.join(" and ") + " sign-in is currently unavailable." : "";
    methods.hidden = Boolean(signedIn && linked.google && linked.email && linked.wallet);
  }

  // `acted`: the control the person just used is gone, so focus moves on.
  async function showEnded(acted) {
    await showSession(Object.assign(auth.snapshot(), { isSignedIn: true, sessionExpired: true }));
    if (acted) wallet.focus();
  }

  async function completeSignIn() {
    var session = await auth.refresh();
    if (!session.isSignedIn) throw new Error("session_unavailable");
    if (destination) location.replace(destination);
    else await showSession(session);
  }

  function handleLinkError(result) {
    if (!signedIn) return false;
    if (result.__status === 409) {
      error.textContent = "That method is already linked to an account. Use your existing sign-in method.";
      return true;
    }
    if (result.__status === 401 || result.__status === 403) {
      if (result.error === "invalid_or_expired_code") return false;
      error.textContent = "Sign out and sign in again with your existing method before linking another.";
      return true;
    }
    return false;
  }

  // Keep the initiating control disabled during one attempt. Alternative
  // methods can be used as soon as the attempt finishes or is cancelled.
  async function attempt(button, action, fallback) {
    if (methods.getAttribute("aria-busy") === "true") return;
    error.textContent = "";
    methods.setAttribute("aria-busy", "true");
    button.disabled = true;
    try { await action(); }
    catch (e) {
      var failure = typeof fallback === "function" ? fallback(e) : fallback;
      error.textContent = e && e.message === "session_unavailable"
        ? "Your session could not be confirmed. Allow cookies for this site and try again."
        : failure;
    } finally {
      button.disabled = false;
      methods.removeAttribute("aria-busy");
    }
  }

  function resetEmail() {
    challengeId = null;
    code.value = "";
    verify.hidden = true;
    start.hidden = !emailAvailable;
  }

  start.addEventListener("submit", function (event) {
    event.preventDefault();
    attempt(start.querySelector("button"), async function () {
      var result = await auth.startEmail(email.value.trim(), signedIn ? "link" : "login");
      if (!result.success || !result.challenge_id) {
        if (handleLinkError(result)) return;
        if (result.__status === 429) {
          error.textContent = "Too many requests. Wait a few minutes before requesting another code.";
          return;
        }
        throw new Error("email_request_failed");
      }
      challengeId = result.challenge_id;
      code.value = "";
      start.hidden = true;
      verify.hidden = false;
      status.textContent = "Check " + email.value.trim() + " for a sign-in code. It expires in 10 minutes.";
      code.focus();
    }, "We could not send a code. Try again or choose another sign-in method.");
  });

  verify.addEventListener("submit", function (event) {
    event.preventDefault();
    attempt(verify.querySelector("button"), async function () {
      var result = await auth.verifyEmail(challengeId, code.value.trim());
      if (!result.success) {
        if (handleLinkError(result)) return;
        if (result.__status === 429) {
          error.textContent = "Too many attempts. Request a new code after a few minutes.";
          return;
        }
        throw new Error("verification_failed");
      }
      resetEmail();
      email.value = "";
      await completeSignIn();
    }, "That code could not be verified. Check the digits or request a new code.");
  });

  byId("account-email-change").addEventListener("click", function () {
    if (methods.getAttribute("aria-busy") === "true") return;
    resetEmail();
    error.textContent = "";
    status.textContent = "Enter your email for a new code.";
    email.focus();
  });

  google.addEventListener("click", function () {
    if (methods.getAttribute("aria-busy") === "true") return;
    try {
      if (destination) sessionStorage.setItem(returnKey, destination);
      else sessionStorage.removeItem(returnKey);
    } catch (_) { /* Google can still complete the sign-in at /account/. */ }
    location.assign(auth.googleStartUrl + (signedIn ? "?intent=link" : ""));
  });

  wallet.addEventListener("click", function () {
    attempt(wallet, async function () {
      var address = await window.DefiWallet.connect(wallet);
      if (!address) { status.textContent = "Wallet connection cancelled. Choose a method to try again."; return; }
      status.textContent = "Preparing the message for your wallet.";
      var signer = await window.DefiWallet.signingContext();
      var sign = function (message, account) {
        status.textContent = "Confirm the message in your wallet.";
        return signer.signMessage(message, account);
      };
      if (signedIn) {
        try {
          await auth.linkWallet(address, sign, null, signer);
        } catch (e) {
          if (e.detail && handleLinkError(e.detail)) { status.textContent = ""; return; }
          throw e;
        }
      } else {
        await auth.signIn(address, sign, signer);
      }
      await completeSignIn();
    }, function (e) {
      status.textContent = "";
      var code = String(e && (e.code || e.message) || "").replace(/^(nonce_failed|verify_failed):/, "");
      if (code === "unsupported_chain") return "Switch to Ethereum or Base in your wallet, then try again.";
      if (code === "wallet_chain_changed") return "Your wallet changed networks. Try again on the network you want to use.";
      if (code === "wallet_chain_unavailable" || code === "4900" || code === "4901") return "Could not read the wallet network. Unlock your wallet and try again.";
      if (code === "user_rejected_signature" || code === "4001") return "The signature was declined. Try again and confirm it in your wallet.";
      if (code === "-32002") return "A request is already open in your wallet. Finish or dismiss it there before trying again.";
      return "Wallet sign-in did not finish. Try again or choose another method.";
    });
  });

  function onSignOut(id, end, failed) {
    byId(id).addEventListener("click", function () {
      attempt(this, async function () {
        await end();
        window.DefiWallet.disconnect();
        resetEmail();
        email.value = "";
        await showSession(auth.snapshot());
        wallet.focus();
      }, failed);
    });
  }
  onSignOut("account-signout", auth.signOut, "Sign-out did not finish. Try again.");
  onSignOut("account-signout-all", function () { return auth.signOut("all"); }, "Sign-out did not finish, so other devices may still be signed in. Try again.");

  // Let the click paint before the question holds the page (INP).
  function yieldToPaint() {
    return new Promise(function (done) { requestAnimationFrame(function () { setTimeout(done, 0); }); });
  }

  REMOVABLE.forEach(function (provider) {
    var name = provider === "google" ? "Google" : "email";
    byId("account-remove-" + provider).addEventListener("click", async function () {
      var button = this;
      await yieldToPaint();
      if (!window.confirm("Remove " + name + " as a way to sign in? Other devices signed in without a wallet will be signed out.")) return;
      attempt(button, async function () {
        var result = await auth.api("/api/auth/identities/" + provider, { method: "DELETE" });
        if (!result.success) {
          if (result.__status === 401) return showEnded(true);
          if (result.error === "recent_signin_required") error.textContent = "Sign out and sign in again, then remove " + name + " within 10 minutes.";
          else if (result.error === "last_signin_method") error.textContent = "This is your only sign-in method. Link another one before removing it.";
          else throw new Error("remove_failed");
          return;
        }
        await showSession(auth.snapshot());
        status.textContent = name === "email" ? "Email sign-in was removed." : "Google sign-in was removed.";
        byId("account-signout").focus();
      }, "That sign-in method could not be removed. Reload the page and try again.");
    });
  });

  var exportLink = byId("account-export");
  exportLink.href = auth.accountExportUrl;
  exportLink.addEventListener("click", async function (event) {
    event.preventDefault();
    error.textContent = "";
    try {
      var response = await fetch(auth.accountExportUrl, { credentials: "include" });
      if (response.status === 401) return showEnded(true);
      if (!response.ok) throw new Error("export_unavailable");
      var url = URL.createObjectURL(await response.blob());
      var download = document.createElement("a");
      download.href = url;
      download.download = "defiscoring-account.json";
      download.click();
      setTimeout(function () { URL.revokeObjectURL(url); }, 60000);
    } catch (_) {
      error.textContent = "Your account data could not be downloaded. Try again.";
    }
  });

  async function load() {
    var responses = await Promise.all([auth.init(), auth.loginMethods().catch(function () { return {}; })]);
    var session = responses[0];
    available = responses[1];
    if (session.isSignedIn && !session.sessionExpired && destination && !query.has("auth_error")) {
      location.replace(destination);
      return;
    }
    await showSession(session);
    if (query.has("auth_error")) {
      var reason = query.get("auth_error");
      if (reason === "linked_conflict") error.textContent = "That Google account is already linked to an account.";
      else if (reason === "reauth") error.textContent = "Sign out and sign in again with your existing method before linking Google.";
      else error.textContent = "Google sign-in did not finish. Try again or use another method.";
    }
    if ((googleResult === "google" || googleResult === "google_link") && !session.isSignedIn) {
      error.textContent = "The returned session could not be confirmed. Allow cookies for this site and try again.";
    }
  }

  // Signed in again from another tab: auth.js asks when this page is looked at.
  auth.subscribe(function (session) {
    if (ended && session.isSignedIn && !session.sessionExpired && methods.getAttribute("aria-busy") !== "true") showSession(session);
  });

  load().catch(function () {
    status.textContent = "Unable to load account access. Reload the page to try again.";
  });
})();
