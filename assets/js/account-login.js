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
  var title = byId("account-title");
  var error = byId("account-error");
  var retry = byId("account-retry");
  var dataStatus = byId("account-data-status");
  var query = new URLSearchParams(location.search);
  var googleResult = query.get("signin");
  var returnKey = "defi.account.googleReturn";
  var challengeId = null;
  var emailAvailable = false;
  var available = {};
  var signedIn = false;
  var ended = false; // the session ended while this page was open (#1043)
  var optionsFailed = false; // which methods are offered could not be read
  var resting = "";          // what the status line says when nothing is going on
  var refocus = null;        // where a failed attempt sends the focus once its button works again
  var REMOVABLE = ["google", "email"];
  var PLANS = { free: "Free", pro: "Pro", plus: "Plus", enterprise: "Enterprise" };
  // The page prints the address once; the messages below use the same one.
  var mail = document.querySelector('#account-delete-out a[href^="mailto:"]');
  mail.search = "?subject=Delete%20my%20data";
  var MAIL_LINK = [mail.textContent, mail.href];

  function visible(el) { return Boolean(el && el.isConnected && el.getClientRects().length); }

  /* ---------- one message for the last thing that failed ----------
     There is a single alert. It moves to the field or button it is about, so
     the reader finds it there and a screen reader hears it once. */
  var described = null; // the control the message describes
  function clearError() {
    error.textContent = "";
    if (!described) return;
    described.removeAttribute("aria-invalid");
    var others = (described.getAttribute("aria-describedby") || "").split(" ").filter(function (id) { return id && id !== error.id; });
    if (others.length) described.setAttribute("aria-describedby", others.join(" "));
    else described.removeAttribute("aria-describedby");
    described = null;
  }
  /* at.after: the element the message follows. at.focus: the control it is
     about. at.invalid: what was typed there is wrong. at.link: [text, address]
     of the way on. */
  function fail(text, at) {
    clearError();
    at = at || {};
    (visible(at.after) ? at.after : status).after(error);
    error.textContent = text;
    if (at.link) {
      var link = document.createElement("a");
      link.className = "btn-link";
      link.textContent = at.link[0];
      link.href = at.link[1];
      error.append(" ", link);
    }
    if (!at.focus) return;
    described = at.focus;
    if (at.invalid) described.setAttribute("aria-invalid", "true");
    described.setAttribute("aria-describedby", ((described.getAttribute("aria-describedby") || "") + " " + error.id).trim());
    if (methods.getAttribute("aria-busy") === "true") refocus = at.focus;
    else at.focus.focus();
  }

  /** Something the page needs could not be read. It stays until "Try again" worked. */
  function loadProblem(text) {
    byId("account-load").hidden = !text;
    byId("account-load-error").textContent = text || "";
  }

  // Accept only app pages. In particular an auth redirect may never land on
  // an API endpoint, an external URL or a protocol-relative URL.
  function appDestination(path) {
    if (!path || path[0] !== "/" || path[1] === "/") return null;
    try {
      var target = new URL(path, location.origin);
      if (target.origin !== location.origin || !/^\/(dashboard|account|admin|pricing|research)(\/|$)/.test(target.pathname)) return null;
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

  // Say where a sign-in leads: back to a checkout, for the two plans that have
  // one, or to the page the visitor came from, by the name the sidebar gives it.
  var comeBack = new URL(destination || "/", location.origin);
  var checkout = comeBack.pathname === "/pricing/" ? comeBack.searchParams.get("checkout") : null;
  var plan = checkout === "pro" ? "Pro" : checkout === "plus" ? "Plus" : null;
  function placeName(path) {
    if (path === "/dashboard/") return "the dashboard";
    var names = {};
    try { names = JSON.parse(byId("account-places").textContent); } catch (_) { /* the general names below still hold */ }
    if (Object.prototype.hasOwnProperty.call(names, path)) return "the " + names[path] + " page";
    return path.indexOf("/dashboard/") === 0 ? "the dashboard" : path.indexOf("/research/") === 0 ? "the research pages" : "the page you came from";
  }
  if (destination) {
    byId("account-return").textContent = "After you sign in you will return to " +
      (plan ? "checkout for " + plan : placeName(comeBack.pathname.replace(/\/?$/, "/"))) + ".";
  }

  function shorten(address) { return address.slice(0, 6) + "…" + address.slice(-4); }

  function showWho(session, linked) {
    var who = linked.email_address || (session.primaryWallet && shorten(session.primaryWallet));
    var line = byId("account-who");
    line.textContent = who ? "Account: " : "";
    if (who) {
      var name = document.createElement("strong");
      name.textContent = who;
      line.append(name);
    }
    byId("account-delete-who").textContent = who ? "This is the account of " + who + "." : "";
    var tier = session.subscription && session.subscription.tier;
    // What the pricing page says about the same plan.
    var sub = session.subscription || {}, overdue = sub.status === "past_due", note = "";
    if (sub.status === "incomplete" && tier !== "free") note = "The payment for this plan is not complete. ";
    else if (overdue) note = "Your last payment did not go through. ";
    else if (sub.cancel_at_period_end && tier !== "free") {
      note = (sub.current_period_end ? "It runs until " + new Date(sub.current_period_end).toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" }) + " and" : "It") + " will not renew. ";
    }
    var link = document.createElement("a");
    link.className = "btn-link";
    link.href = "/pricing/";
    link.textContent = (tier && tier !== "free") || overdue ? "Manage your plan" : "See plans";
    byId("account-plan").replaceChildren(tier ? "Plan: " + (PLANS[tier] || tier) + ". " + note : "Your plan could not be read. ", link);
  }

  async function showSession(session) {
    ended = Boolean(session.isSignedIn && session.sessionExpired);
    signedIn = session.isSignedIn && !ended;
    var unknown = !session.isSignedIn && Boolean(session.error);
    byId("account-return").hidden = signedIn || !destination;
    byId("account-intro").hidden = signedIn || ended;
    title.textContent = signedIn ? "Your account" : "Sign in to your account";
    byId("account-session").hidden = byId("account-end").hidden = !signedIn;
    byId("account-browse").hidden = signedIn;
    byId("account-methods-title").hidden = !signedIn;
    byId("account-export-in").hidden = byId("account-delete-in").hidden = !signedIn;
    byId("account-delete-out").hidden = signedIn;
    byId("account-export-more").open = !signedIn;
    // Do not offer an already-linked method until its state is known.
    methods.hidden = true;
    resting = signedIn ? "You are signed in."
      : ended ? "Your session has ended. Nothing you saved was deleted. Sign in again to carry on."
      : unknown ? "We could not check whether you are signed in."
      : "Choose a sign-in method. Use the same method each time, or link another from your account.";
    status.textContent = resting;
    loadProblem(optionsFailed ? "We could not load the sign-in options. Check your connection and try again."
      : unknown ? "Check your connection and try again." : "");
    var linked = {};
    var summary = byId("account-linked");
    summary.textContent = "";
    REMOVABLE.forEach(function (p) { byId("account-remove-" + p).hidden = true; });
    if (signedIn) {
      showWho(session, {});
      linked = await auth.identityMethods().catch(function () { return {}; });
      if (linked.__status === 401) return showEnded();
      if (!linked.success) {
        loadProblem("We could not load your sign-in methods. Check your connection and try again.");
        return;
      }
      showWho(session, linked);
      var labels = [linked.wallet && "crypto wallet", linked.google && "Google", linked.email && "email"].filter(Boolean);
      summary.textContent = "Linked sign-in methods: " + labels.join(", ") + ".";
      // The last method cannot be removed; the server refuses it as well.
      REMOVABLE.forEach(function (p) { byId("account-remove-" + p).hidden = !linked[p] || labels.length < 2; });
    }
    start.querySelector("button").textContent = signedIn ? "Add email sign-in" : "Send sign-in code";
    verify.querySelector("button").textContent = signedIn ? "Verify and link email" : "Verify and sign in";
    byId("account-wallet-block").hidden = Boolean(signedIn && linked.wallet);
    wallet.textContent = signedIn ? "Link a crypto wallet" : "Sign in with a crypto wallet";
    // A wallet needs none of the options, so it stays on offer without them.
    byId("account-google-block").hidden = optionsFailed || Boolean(signedIn && linked.google);
    google.disabled = available.google !== true;
    google.textContent = signedIn ? "Link a Google account" : "Continue with Google";
    emailAvailable = available.email === true && !linked.email;
    resetEmail();
    byId("account-email-block").hidden = !emailAvailable;
    var missing = optionsFailed ? [] : [!linked.google && google.disabled && "Google", !linked.email && available.email !== true && "email"].filter(Boolean);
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
    if (destination) return location.replace(destination);
    await showSession(session);
    title.focus(); // the control that was used is gone
  }

  function handleLinkError(result, at) {
    if (!signedIn) return false;
    if (result.__status === 409) {
      fail("That method is already linked to an account. Use your existing sign-in method.", at);
      return true;
    }
    if (result.error === "recent_signin_required") {
      fail("Sign out and sign in again with your existing method before linking another.", at);
      return true;
    }
    return false;
  }

  // Keep the initiating control disabled during one attempt. Alternative
  // methods can be used as soon as the attempt finishes or is cancelled.
  // `at` says where a failure is shown: see fail().
  async function attempt(button, action, fallback, at) {
    if (methods.getAttribute("aria-busy") === "true") return;
    clearError();
    dataStatus.textContent = "";
    refocus = null;
    methods.setAttribute("aria-busy", "true");
    button.disabled = true;
    try { await action(); }
    catch (e) {
      fail(e && e.message === "session_unavailable"
        ? "Your session could not be confirmed. Allow cookies for this site and try again."
        : typeof fallback === "function" ? fallback(e) : fallback, at || { after: button, focus: button });
    } finally {
      button.disabled = false;
      methods.removeAttribute("aria-busy");
      // An instruction for a step that is over must not stand beside the error.
      if (error.textContent) status.textContent = resting;
      // A disabled button drops the focus: give it back.
      if (visible(refocus)) refocus.focus();
      else if (document.activeElement === document.body || !document.activeElement) (visible(button) ? button : title).focus();
    }
  }

  function resetEmail() {
    challengeId = null;
    code.value = "";
    verify.hidden = true;
    start.hidden = !emailAvailable;
  }

  var atEmail = { after: email, focus: email };
  var atCode = { after: code, focus: code };
  var atWrongCode = { after: code, focus: code, invalid: true };

  start.addEventListener("submit", function (event) {
    event.preventDefault();
    attempt(start.querySelector("button"), async function () {
      var result = await auth.startEmail(email.value.trim(), signedIn ? "link" : "login");
      if (!result.success || !result.challenge_id) {
        if (handleLinkError(result, atEmail)) return;
        if (result.__status === 429) {
          fail("Too many requests. Wait a few minutes before requesting another code.", atEmail);
          return;
        }
        throw new Error("email_request_failed");
      }
      challengeId = result.challenge_id;
      code.value = "";
      start.hidden = true;
      verify.hidden = false;
      resting = "Check " + email.value.trim() + " for a sign-in code. It expires in 10 minutes.";
      status.textContent = resting;
      code.focus();
    }, "We could not send a code. Try again or choose another sign-in method.", atEmail);
  });

  verify.addEventListener("submit", function (event) {
    event.preventDefault();
    attempt(verify.querySelector("button"), async function () {
      var result = await auth.verifyEmail(challengeId, code.value.trim());
      if (!result.success) {
        if (handleLinkError(result, atCode)) return;
        if (result.__status === 429) {
          fail("Too many attempts. Request a new code after a few minutes.", atCode);
          return;
        }
        if (result.__status < 500) {
          fail("That code could not be verified. Check the digits or request a new code.", atWrongCode);
          return;
        }
        throw new Error("verification_failed");
      }
      resetEmail();
      email.value = "";
      await completeSignIn();
    }, "We could not check the code. Check your connection and try again.", atCode);
  });

  byId("account-email-change").addEventListener("click", function () {
    if (methods.getAttribute("aria-busy") === "true") return;
    resetEmail();
    clearError();
    resting = "Enter your email for a new code.";
    status.textContent = resting;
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
          var said = e.detail || {}, at = { after: wallet, focus: wallet };
          if (auth.isSessionExpired()) return showEnded(true);
          if (handleLinkError(said, at)) return;
          if (said.error === "wallet_limit_reached") {
            fail("Your " + (PLANS[said.current_tier] || "current") + " plan includes " + said.limit + " linked wallet" + (said.limit === 1 ? "" : "s") +
              " and you have " + said.current + ", so nothing was linked. " +
              (said.current_tier === "free" ? "Choose a larger plan to link more." : "Unlink " + (said.current > said.limit ? said.current - said.limit + 1 : "one") + " in the dashboard's wallet menu to make room."),
              { after: wallet, focus: wallet, link: ["See plans", "/pricing/"] });
            return;
          }
          if (said.__status !== 401 || said.error === "unauthorized") throw e;
          console.warn("[account] signature not accepted:", said.error);
          fail("The signature was not accepted, so the wallet was not linked. You are still signed in. Try again and approve the request within 5 minutes.", at);
          return;
        }
      } else {
        await auth.signIn(address, sign, signer);
      }
      await completeSignIn();
    }, function (e) {
      return window.DefiWallet.problem(e) || (signedIn ? "The wallet was not linked. Try again or choose another method."
        : "Wallet sign-in did not finish. Try again or choose another method.");
    });
  });

  function onSignOut(id, end, done, failed) {
    byId(id).addEventListener("click", function () {
      attempt(this, async function () {
        await end();
        window.DefiWallet.disconnect();
        resetEmail();
        email.value = "";
        await showSession(auth.snapshot());
        status.textContent = done;
        wallet.focus();
      }, failed, { after: byId("account-signout-all"), focus: this });
    });
  }
  onSignOut("account-signout", auth.signOut, "You have signed out.", "Sign-out did not finish. Try again.");
  onSignOut("account-signout-all", function () { return auth.signOut("all"); }, "You have signed out on every device.", "Sign-out did not finish, so other devices may still be signed in. Try again.");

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
          var at = { after: button, focus: button };
          if (result.error === "recent_signin_required") fail("Sign out and sign in again, then remove " + name + " within 10 minutes.", at);
          else if (result.error === "last_signin_method") fail("This is your only sign-in method. Link another one before removing it.", at);
          else throw new Error("remove_failed");
          return;
        }
        await showSession(auth.snapshot());
        status.textContent = name === "email" ? "Email sign-in was removed." : "Google sign-in was removed.";
        byId("account-signout").focus();
      }, "That sign-in method could not be removed. Reload the page and try again.");
    });
  });

  /* ---------- a copy of the data ---------- */

  /** Fetches a JSON file and hands it to the browser. Returns what it holds. */
  async function saveFile(url, name) {
    var response = await fetch(url, { credentials: "include" });
    if (!response.ok) throw Object.assign(new Error("export_unavailable"), { status: response.status });
    var text = await response.text();
    var data = JSON.parse(text);
    var file = URL.createObjectURL(new Blob([text], { type: "application/json" }));
    var download = document.createElement("a");
    download.href = file;
    download.download = name;
    download.click();
    setTimeout(function () { URL.revokeObjectURL(file); }, 60000);
    return data;
  }
  function sayDownloaded(complete) {
    dataStatus.textContent = complete ? "Your download has started."
      : "Your download has started, but some records could not be read and are missing from the file. Try again later for the rest.";
  }

  byId("account-export").addEventListener("click", function () {
    attempt(this, async function () {
      try {
        var data = await saveFile(auth.accountExportUrl, "defiscoring-account.json");
        sayDownloaded(data.complete !== false);
      } catch (e) {
        if (e.status === 401) return showEnded(true);
        throw e;
      }
    }, "Your account data could not be downloaded. Try again.");
  });

  var address = byId("account-address");
  byId("account-address-form").addEventListener("submit", function (event) {
    event.preventDefault();
    var typed = address.value.trim();
    var at = { after: address, focus: address };
    if (!/^0x[0-9a-fA-F]{40}$/.test(typed)) {
      dataStatus.textContent = "";
      fail("Enter a full wallet address: 0x followed by 40 letters and digits.", { after: address, focus: address, invalid: true });
      return;
    }
    attempt(this.querySelector("button"), async function () {
      try {
        var data = await saveFile(auth.accountExportUrl + "?address=" + typed.toLowerCase(), "defiscoring-" + typed.toLowerCase() + ".json");
        sayDownloaded(Object.values(data.tables || {}).every(Array.isArray));
      } catch (e) {
        if (e.status !== 429) throw e;
        fail("Too many requests. Wait a minute and try again.", at);
      }
    }, "The records could not be downloaded. Try again.", at);
  });

  /* ---------- deletion ----------
     The dialog says what goes and what stays. What the answer means is decided
     here for every status, so that the page never says more was deleted than
     the server said. */
  var dialog = byId("account-delete-dialog");
  var sure = byId("account-delete-sure");
  var go = byId("account-delete-go");
  var deleting = false;

  byId("account-delete-signin").addEventListener("click", function (event) {
    event.preventDefault();
    title.focus();
    title.scrollIntoView({ block: "start" });
  });
  byId("account-delete").addEventListener("click", function () {
    if (methods.getAttribute("aria-busy") === "true") return;
    clearError();
    dataStatus.textContent = "";
    sure.checked = false;
    dialog.showModal();
    dialog.scrollTop = 0;
    byId("account-delete-heading").focus();
  });
  byId("account-delete-cancel").addEventListener("click", function () { if (!deleting) dialog.close(); });
  // While the request is on its way there is nothing left to cancel.
  // A browser closes a dialog on the second Escape whatever "cancel" says, so
  // the key is stopped as well.
  dialog.addEventListener("cancel", function (event) { if (deleting) event.preventDefault(); });
  dialog.addEventListener("keydown", function (event) { if (deleting && event.key === "Escape") event.preventDefault(); });
  dialog.addEventListener("close", function () {
    if (dialog.contains(error)) clearError(); // it was about this dialog
  });

  function setDeleting(on) {
    deleting = on;
    go.textContent = on ? "Deleting…" : "Delete permanently";
    // Not `disabled`: that would drop the focus out of the dialog.
    [go, byId("account-delete-cancel")].forEach(function (b) {
      if (on) b.setAttribute("aria-disabled", "true"); else b.removeAttribute("aria-disabled");
    });
  }

  function keepDialog(text, link) {
    setDeleting(false);
    if (!dialog.open) dialog.showModal();
    fail(text, { after: sure.parentNode, focus: go, link: link });
    go.scrollIntoView({ block: "nearest" }); // it had the focus already, so focusing scrolls nothing
  }

  /** The session is gone with the account, so the page goes back to its start. */
  async function afterDeletion(text, incomplete) {
    window.DefiWallet.disconnect();
    email.value = "";
    var session = await auth.refresh().catch(function () { return auth.snapshot(); });
    dialog.close();
    await showSession(Object.assign({}, session, { isSignedIn: false, sessionExpired: false }));
    if (incomplete) fail(text, { link: MAIL_LINK });
    else status.textContent = text;
    title.focus();
  }

  async function onDeleteAnswer(result) {
    var code = result.__status;
    if (code === 200 && result.success) return afterDeletion("Your account and its data were deleted. You have been signed out.");
    if (code === 207) {
      // Stopped at the first step: the account and the session are still there.
      if (result.errors && result.errors.account_risk) {
        return keepDialog("Your account was not deleted, but some saved reports may be gone. You are still signed in. Try again later, or email us:", MAIL_LINK);
      }
      return afterDeletion("Only part of your data was deleted, and you have been signed out. To have the rest deleted, email", true);
    }
    if (code === 401) { dialog.close(); return showEnded(true); }
    if (code === 409 || code === 503) {
      return keepDialog(typeof result.message === "string" ? result.message : "Your data could not be read, so nothing was deleted. Try again later.",
        result.error === "subscription_active" ? ["Open the Pricing page", "/pricing/"] : null);
    }
    if (code === 429 || code === 403) return keepDialog("The request was refused, so nothing was deleted. Wait a minute and try again.");
    return noDeleteAnswer();
  }

  /** The request may have been carried out: look at the session before saying anything. */
  async function noDeleteAnswer() {
    var session = await auth.refresh().catch(function () { return null; });
    if (!session || session.error) return keepDialog("We got no answer, so we do not know whether your data was deleted. Check your connection, then reload this page.");
    if (session.isSignedIn) return keepDialog("We got no clear answer. Your account still exists, but some of its data may be gone. Try again later, or email us:", MAIL_LINK);
    return afterDeletion("We got no final answer. You have been signed out, but we cannot say whether everything was deleted. To have it checked, email", true);
  }

  byId("account-delete-form").addEventListener("submit", async function (event) {
    event.preventDefault();
    if (deleting) return;
    setDeleting(true);
    clearError();
    try {
      var result = await auth.api("/api/account/delete", { method: "POST" }).catch(function () { return null; });
      if (result) await onDeleteAnswer(result); else await noDeleteAnswer();
    } finally {
      setDeleting(false);
    }
  });

  /* ---------- start ---------- */

  async function load(again) {
    var responses = await Promise.all([
      again ? auth.refresh().catch(function () { return Object.assign(auth.snapshot(), { error: "session_check_failed" }); }) : auth.init(),
      auth.loginMethods().catch(function () { return {}; }),
    ]);
    var session = responses[0];
    available = responses[1];
    // No clear answer is not "switched off".
    optionsFailed = typeof available.email !== "boolean" || typeof available.google !== "boolean";
    if (session.isSignedIn && !session.sessionExpired && destination && !query.has("auth_error")) {
      location.replace(destination);
      return;
    }
    await showSession(session);
    if (again) return;
    if (query.has("auth_error")) {
      var reason = query.get("auth_error");
      fail(reason === "linked_conflict" ? "That Google account is already linked to an account."
        : reason === "reauth" ? "Sign out and sign in again with your existing method before linking Google."
        : "Google sign-in did not finish. Try again or use another method.", { after: google });
    }
    if ((googleResult === "google" || googleResult === "google_link") && !session.isSignedIn) {
      fail("The returned session could not be confirmed. Allow cookies for this site and try again.", { after: google });
    }
  }

  retry.addEventListener("click", function () {
    attempt(retry, function () {
      status.textContent = "Loading…";
      return load(true);
    }, "That did not work. Reload the page to try again.");
  });

  // Signed in again from another tab: auth.js asks when this page is looked at.
  auth.subscribe(function (session) {
    if (ended && session.isSignedIn && !session.sessionExpired && methods.getAttribute("aria-busy") !== "true") showSession(session);
  });

  load().catch(function () {
    status.textContent = "Unable to load account access. Reload the page to try again.";
  });
})();
