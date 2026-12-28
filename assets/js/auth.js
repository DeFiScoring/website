/* ---------------------------------------------------------------------------
   DeFiScoring auth singleton — `window.DefiAuth`
   ---------------------------------------------------------------------------
   Wraps the worker's SIWE flow so any dashboard page can:
     await DefiAuth.init();         // hydrate from /api/auth/me
     DefiAuth.subscribe(cb);        // observer pattern; cb(state)
     await DefiAuth.signIn(addr, signFn, { chainId });   // primary login
     await DefiAuth.linkWallet(addr, signFn, label, { chainId });  // attach extra wallet
     await DefiAuth.signOut();
     await DefiAuth.unlinkWallet(addr);
     await DefiAuth.listWallets();  // -> array

   `signFn(message, address)` returns a personal_sign signature.
   For an injected wallet, get the signer and network from DefiWallet.signingContext().

   Truth lives in the ds_session cookie + the cached `/api/auth/me` response.
   We never put auth tokens in localStorage.
--------------------------------------------------------------------------- */
(function (global) {
  "use strict";

  var WORKER = (global.DEFI_RISK_WORKER_URL || "").replace(/\/$/, "");

  var state = {
    ready: false,
    user: null,           // { id, primary_wallet, email, display_name, is_admin } or null
    subscription: null,   // { tier, status, ... } or null
    wallets: [],          // [{ wallet_address, label, is_primary, ... }]
    error: null,
    expired: false,       // a call found no session while the session looked live (#1043)
  };
  var early401 = false;   // the same, but it arrived before /api/auth/me had answered

  var subscribers = [];
  var initPromise = null;

  function notify() {
    subscribers.forEach(function (cb) {
      try { cb(snapshot()); } catch (e) { console.error("[DefiAuth] subscriber error", e); }
    });
  }
  function snapshot() {
    return {
      ready: state.ready,
      isSignedIn: !!state.user,
      user: state.user,
      subscription: state.subscription,
      tier: state.subscription ? state.subscription.tier : "free",
      wallets: state.wallets.slice(),
      // HTTP status of a failed wallet read (0: no answer), else null. With it
      // set, an empty `wallets` is not "no linked wallets" (#1043).
      walletsError: state.walletsError == null ? null : state.walletsError,
      primaryWallet: state.user ? state.user.primary_wallet : null,
      error: state.error,
      sessionExpired: state.expired,
    };
  }

  /* ---------- session-expiry signal (#1043) ----------
     Pages fetch their own data, so a session that ends mid-task used to show
     up only as each page's own "sign in" or empty state, under a wallet bar
     that still showed the wallet and the plan. Every /api/ response is
     observed here (never altered): the first one that says there is no session
     while it looks live marks it ended, once, for every dashboard page. The
     status alone does not say so: a wrong sign-in code and a rejected
     signature are 401 as well. */
  function isApiCall(url) {
    var u;
    try { u = new URL(url, global.location.href); } catch (e) { return false; }
    var origins = [global.location.origin];
    if (WORKER) { try { origins.push(new URL(WORKER).origin); } catch (e) {} }
    if (origins.indexOf(u.origin) < 0) return false;
    return u.pathname.indexOf("/api/") === 0;
  }

  // What requireSession() in worker/lib/auth.js answers. With the one reason
  // left out the server cannot check any session, so nothing is known about this one.
  function saysNoSession(body) {
    return !!body && body.error === "unauthorized" && body.reason !== "session_hmac_key_unset";
  }

  function markExpired() {
    if (state.expired || !state.user) return;
    state.expired = true;
    try {
      global.dispatchEvent(new CustomEvent("defi:session-expired", { detail: snapshot() }));
    } catch (e) {}
  }

  async function noteResponse(url, r) {
    if (!r || r.status !== 401 || !isApiCall(url)) return;
    var body = await r.clone().json().catch(function () { return null; });
    if (!saysNoSession(body)) return;
    if (!state.ready) { early401 = true; return; }
    markExpired();
  }

  var nativeFetch = global.fetch;
  if (typeof nativeFetch === "function" && !nativeFetch.__defiObserved) {
    var observed = function (input, init) {
      var url = typeof input === "string" ? input : (input && input.url) || String(input);
      // The page gets a 401 once it is noted, so what it asks here next is up to date.
      return nativeFetch.apply(global, arguments).then(function (r) {
        return r && r.status === 401 ? noteResponse(url, r).then(function () { return r; }) : r;
      });
    };
    observed.__defiObserved = true;
    global.fetch = observed;
  }

  function api(path, opts) {
    opts = opts || {};
    return fetch(WORKER + path, Object.assign({
      credentials: "include",
      headers: Object.assign({ "content-type": "application/json" }, opts.headers || {}),
    }, opts)).then(function (r) {
      return r.json().then(function (j) { j.__status = r.status; return j; }).catch(function () {
        return { success: false, error: "non_json_response", __status: r.status };
      });
    });
  }

  /* ---------- SIWE message builder (EIP-4361) ----------
     The domain is this page's host. The Worker accepts it only if it is the
     host the request comes from (its Origin) AND is in ALLOWED_ORIGINS (plus
     the canonical defiscoring.com); worker/lib/auth.js siweDomainsFor (#80).
     For dev preview hosts you must add that host to ALLOWED_ORIGINS,
     otherwise the worker returns "domain_mismatch". */
  function nowIso() { return new Date().toISOString().replace(/\.\d{3}Z$/, "Z"); }
  function expIso(seconds) {
    return new Date(Date.now() + seconds * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
  }

  function buildSiweMessage(opts) {
    // opts: { address, nonce, statement, domain, uri, chainId }
    var domain = opts.domain || global.location.host;
    var uri = opts.uri || (global.location.origin + "/");
    var chainId = opts.chainId || 1;
    var statement = opts.statement || "Sign in to DeFi Scoring to access your dashboard, alerts, and saved wallets.";
    var lines = [
      domain + " wants you to sign in with your Ethereum account:",
      opts.address,
      "",
      statement,
      "",
      "URI: " + uri,
      "Version: 1",
      "Chain ID: " + chainId,
      "Nonce: " + opts.nonce,
      "Issued At: " + nowIso(),
      "Expiration Time: " + expIso(300),
    ];
    return lines.join("\n");
  }

  /* ---------- core flows ---------- */

  /* Who is signed in, for the other tabs: a browser tells them when this
     changes. Only the account id, and none after signing out. An ended session
     leaves it, so that the same person signing in again disturbs nothing. */
  var WHO = "defi_session_user";
  function tellTabs(id) {
    try { if (id) localStorage.setItem(WHO, id); else localStorage.removeItem(WHO); } catch (e) { /* no storage: Back still asks */ }
  }

  // Checks are numbered. An answer that arrives after the one to a later check is
  // out of date and changes nothing.
  var asked = 0, answered = 0;

  /** The number of this check, or 0 when a later one has already been answered. */
  async function fetchMe() {
    var n = ++asked, r;
    try { r = await api("/api/auth/me"); } catch (e) { if (n < answered) return 0; throw e; }
    if (n < answered) return 0;
    answered = n;
    if (r && r.success) {
      if (r.user) tellTabs(r.user.id);
      state.user = r.user;
      state.subscription = r.subscription;
      state.error = null;
      state.expired = false;
    } else {
      state.user = null;
      state.subscription = null;
      // A failing service did not say "signed out": a reader that must not mix
      // the two up finds the difference in `error`.
      state.error = r && r.__status >= 500 ? "session_check_failed" : null;
    }
    return n;
  }

  async function fetchWallets() {
    var n = answered;
    state.walletsError = null;
    if (!state.user) { state.wallets = []; return; }
    var r = null;
    try { r = await api("/api/wallets"); } catch (e) { if (n < answered) return; state.wallets = []; state.walletsError = 0; throw e; }
    if (n < answered) return;
    var ok = !!(r && r.success);
    state.wallets = ok ? (r.wallets || []) : [];
    if (!ok) state.walletsError = (r && r.__status) || 0;
  }

  async function init() {
    if (initPromise) return initPromise;
    initPromise = (async function () {
      var n = 0;
      try {
        n = await fetchMe();
        if (n && state.user) await fetchWallets();
      } catch (e) {
        n = answered;
        state.error = e.message || String(e);
      }
      // Otherwise the later check says when it is done.
      if (n === answered) {
        state.ready = true;
        notify();
        if (early401) { early401 = false; markExpired(); }
      }
      return snapshot();
    })();
    return initPromise;
  }

  async function refresh() {
    var n = await fetchMe();
    if (!n) return snapshot();
    try {
      if (state.user) await fetchWallets(); else state.wallets = [];
    } finally {
      if (n === answered) {
        state.ready = true;   // the first check may still be waiting for its answer
        notify();
      }
    }
    return snapshot();
  }

  function noncePath(address, opts, intent) {
    var path = "/api/auth/nonce?" + (intent ? "intent=" + intent + "&" : "") + "address=" + encodeURIComponent(address);
    return opts && opts.chainId != null ? path + "&chain_id=" + encodeURIComponent(opts.chainId) : path;
  }

  async function signIn(address, signFn, opts) {
    if (!address || !/^0x[0-9a-fA-F]{40}$/.test(address)) throw new Error("invalid_address");
    if (typeof signFn !== "function") throw new Error("missing_sign_fn");

    // Pass ?address= so the worker returns the EIP-55 checksum form. Strict
    // wallets (Coinbase Wallet) reject SIWE messages with a lowercase address
    // line even though they themselves return lowercase from eth_requestAccounts.
    var nonceResp = await api(noncePath(address, opts));
    if (!nonceResp.success) throw new Error("nonce_failed:" + nonceResp.error);

    // Use checksummed form in the message body, but keep `address` (whatever
    // the wallet returned) as params[1] of personal_sign — wallets reject
    // mismatches between params[1] and the account they're authorized for.
    var addrInMessage = nonceResp.address_checksum || address;

    var message = buildSiweMessage({
      address: addrInMessage,
      nonce: nonceResp.nonce,
      domain: (opts && opts.domain) || global.location.host,
      uri: (opts && opts.uri) || (global.location.origin + "/"),
      chainId: (opts && opts.chainId) || 1,
    });

    var signature = await signFn(message, address);
    if (!signature) throw new Error("user_rejected_signature");

    var verify = await api("/api/auth/verify", {
      method: "POST", body: JSON.stringify({ message: message, signature: signature }),
    });
    if (!verify.success) throw new Error("verify_failed:" + verify.error);

    await refresh();
    return snapshot();
  }

  async function signOut(all) {
    var result = await api("/api/auth/" + (all === "all" ? "sessions/revoke-all" : "logout"), { method: "POST" });
    if (!result.success) throw new Error("sign_out_failed");
    tellTabs(null);
    answered = ++asked;   // a check from before this says nothing any more
    state.user = null;
    state.subscription = null;
    state.wallets = [];
    state.expired = false;
    notify();
    return snapshot();
  }

  /* What went wrong and what to do next, for the pages that show the error as
     it is. `code` keeps the machine reason. Another account owning the wallet
     says nothing about that account. */
  var WALLET_PROBLEMS = {
    wallet_owned_by_another_user: "this wallet already belongs to another account. Sign in with that wallet to use that account, or unlink it there first. Accounts are not merged. If you do not know that account, contact support.",
    wallet_limit_reached: "your plan has no room for another wallet. Unlink one or change plan.",
    recent_signin_required: "for your safety, sign out and sign in again, then retry.",
    unsupported_chain: "switch to Ethereum or Base in your wallet and try again.",
    cannot_unlink_primary_wallet: "this is your main wallet, so it cannot be unlinked.",
    last_signin_method: "this is your only way to sign in. Add another one first, under Account.",
    user_rejected_signature: "no signature was given, so nothing changed.",
    nonce_lookup_failed: "we could not check the signature right now. Nothing changed. Try again in a minute.",
  };
  function walletProblem(code, detail) {
    var known = Object.prototype.hasOwnProperty.call(WALLET_PROBLEMS, code);
    var err = new Error(known ? WALLET_PROBLEMS[code] : "something went wrong and nothing changed. Try again.");
    err.code = code || "unknown";
    err.detail = detail || null;
    return err;
  }

  async function linkWallet(address, signFn, label, opts) {
    if (!state.user) throw new Error("not_signed_in");
    if (!address || !/^0x[0-9a-fA-F]{40}$/.test(address)) throw new Error("invalid_address");
    if (typeof signFn !== "function") throw new Error("missing_sign_fn");

    var nonceResp = await api(noncePath(address, opts, "link"));
    if (!nonceResp.success) throw walletProblem(nonceResp.error, nonceResp);

    var addrInMessage = nonceResp.address_checksum || address;

    var message = buildSiweMessage({
      address: addrInMessage, nonce: nonceResp.nonce,
      statement: "Link this wallet to your DeFi Scoring account.",
      chainId: opts && opts.chainId,
    });

    var signature = await signFn(message, address);
    if (!signature) throw walletProblem("user_rejected_signature");

    var r = await api("/api/wallets/link", {
      method: "POST",
      body: JSON.stringify({ message: message, signature: signature, label: label || null }),
    });
    if (!r.success) throw walletProblem(r.error, r);
    await fetchWallets();
    notify();
    return r;
  }

  async function unlinkWallet(address) {
    if (!state.user) throw new Error("not_signed_in");
    var r = await api("/api/wallets/" + encodeURIComponent(address), { method: "DELETE" });
    if (!r.success) throw walletProblem(r.error, r);
    await fetchWallets();
    notify();
    return r;
  }

  async function listWallets() {
    if (!state.user) return [];
    await fetchWallets();
    notify();
    return state.wallets.slice();
  }

  /* ---------- signing in or out elsewhere (#1043) ----------
     "Sign in again" leaves the page, and people also sign in from another
     tab. An ended page asks once more when it is shown again. A page the
     browser kept in memory (Back) can show a session that has since ended or
     changed, so it always asks. No clear answer changes nothing. */
  var rechecking = false;
  async function recheck(always) {
    if (rechecking || !state.ready || !(always || state.expired)) return;
    rechecking = true;
    var was = state.user && state.user.id;
    try {
      // A failing server says nothing about the session, and on an ended page
      // a 401 is no news: neither may redraw anything.
      var r = await api("/api/auth/me");
      if (r.success || (always && r.__status === 401)) await refresh();
      // The page kept in memory still shows what the earlier person saw, and
      // most pages draw that only once: load it again for whoever is here now.
      // After refresh(), so that the new page starts from their wallet.
      if (always && was && (r.__status === 401 || (r.success && r.user && r.user.id !== was))) global.location.reload();
    } catch (e) { /* offline: the page keeps what it said */ } finally { rechecking = false; }
  }
  global.addEventListener("pageshow", function (e) { if (e.persisted) recheck(true); });
  document.addEventListener("visibilitychange", function () { if (document.visibilityState === "visible") recheck(false); });
  global.addEventListener("focus", function () { recheck(false); });
  // Another tab signed out, or signed in as someone else. This tab would still
  // show the earlier person's data, and save into the new person's account.
  global.addEventListener("storage", function (e) {
    if (e.key === WHO && state.user && e.newValue !== state.user.id) recheck(true);
  });

  function subscribe(cb) {
    if (typeof cb !== "function") return function () {};
    subscribers.push(cb);
    if (state.ready) { try { cb(snapshot()); } catch (e) {} }
    return function unsubscribe() {
      var i = subscribers.indexOf(cb);
      if (i >= 0) subscribers.splice(i, 1);
    };
  }

  /* ---------- helper: MetaMask sign-fn ---------- */

  async function metamaskSign(message, address) {
    var eth = global.ethereum;
    if (!eth) throw new Error("no_wallet_extension");
    return eth.request({ method: "personal_sign", params: [message, address] });
  }

  async function ensureMetamaskAccount() {
    var eth = global.ethereum;
    if (!eth) throw new Error("no_wallet_extension");
    var accounts = await eth.request({ method: "eth_requestAccounts" });
    if (!accounts || !accounts.length) throw new Error("no_account_returned");
    return accounts[0].toLowerCase();
  }

  /* ---------- public API ---------- */

  global.DefiAuth = {
    init: init,
    refresh: refresh,
    snapshot: snapshot,
    subscribe: subscribe,
    loginMethods: function () { return api("/api/auth/methods"); },
    identityMethods: function () { return api("/api/auth/identities"); },
    api: api,
    startEmail: function (email, intent) {
      return api("/api/auth/email/start", { method: "POST", body: JSON.stringify({ email: email, intent: intent }) });
    },
    verifyEmail: function (challengeId, code) {
      return api("/api/auth/email/verify", {
        method: "POST", body: JSON.stringify({ challenge_id: challengeId, code: code }),
      });
    },
    googleStartUrl: WORKER + "/api/auth/google/start",
    accountExportUrl: WORKER + "/api/account/export",
    signIn: signIn,
    signOut: signOut,
    linkWallet: linkWallet,
    unlinkWallet: unlinkWallet,
    listWallets: listWallets,
    metamaskSign: metamaskSign,
    ensureMetamaskAccount: ensureMetamaskAccount,
    isReady: function () { return state.ready; },
    isSessionExpired: function () { return state.expired; },
  };

  // Auto-init so other scripts can subscribe without racing.
  init();
})(window);
