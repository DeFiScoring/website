/* ---------------------------------------------------------------------------
   First-time onboarding modal + soft upgrade nudge.
   ---------------------------------------------------------------------------
   Storage keys (all localStorage):
     defi_onboarding_state -> { status:"new"|"in_progress"|"complete"|"skipped",
                                step:1..4, started_at, finished_at }
     defi_scan_count       -> integer (wallet scans on this browser)
     defi_nudge_state      -> { dismissed_at:ms, last_shown_scan:int }

   The dialog opens by itself only on /dashboard/ for someone who is signed out,
   and for a tour that is under way. Anyone else who never took it gets one line
   that offers it. Settings has a button that starts it again.

   Modal walks 4 steps:
     1. Welcome → Sign in via SIWE (DefiAuth)
     2. First scan → fetch /api/wallet-score (GET), show 300-850 number,
        confetti for >= 670.
     3. Stay protected → pre-fill HF<1.3 rule for largest borrow position;
        Pro+ users can one-click create, and add the address they sign in
        with when there is none for alerts (onboarding-rule.js). Free users
        see what Pro adds, and go on.
     4. Unlock more → soft upsell to /pricing/ + "Done"

   Soft nudge: after the user's 5th scan on the free tier we show a
   dismissible banner above dashboard content. Re-arms after 7 days.
--------------------------------------------------------------------------- */
(function () {
  "use strict";

  var WORKER = (window.DEFI_RISK_WORKER_URL || "").replace(/\/$/, "");
  var KEY_OB = "defi_onboarding_state";
  var KEY_SCAN = "defi_scan_count";
  var KEY_NUDGE = "defi_nudge_state";
  var NUDGE_AFTER_SCANS = 5;
  var NUDGE_REARM_MS = 7 * 24 * 60 * 60 * 1000;

  function readJson(k, fallback) {
    try { return JSON.parse(localStorage.getItem(k) || "null") || fallback; }
    catch { return fallback; }
  }
  function writeJson(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (_) {} }

  function getOb() { return readJson(KEY_OB, { status: "new", step: 1 }); }
  function setOb(patch) {
    var s = Object.assign(getOb(), patch);
    writeJson(KEY_OB, s);
    return s;
  }

  function api(path, opts) {
    opts = opts || {};
    return fetch(WORKER + path, Object.assign({
      credentials: "include",
      headers: Object.assign({ "content-type": "application/json" }, opts.headers || {}),
    }, opts)).then(function (r) {
      return r.json().then(function (j) { j.__status = r.status; return j; })
        .catch(function () { return { success: false, error: "non_json", __status: r.status }; });
    });
  }

  // Every deferred script has run by DOMContentLoaded.
  function scriptsRun() {
    return domReady ? Promise.resolve()
      : new Promise(function (r) { document.addEventListener("DOMContentLoaded", r, { once: true }); });
  }
  var domReady = document.readyState === "complete";
  document.addEventListener("DOMContentLoaded", function () { domReady = true; });

  function lessMotion() { return window.matchMedia("(prefers-reduced-motion: reduce)").matches; }

  /* ---------- Confetti ---------- */
  function confetti() {
    if (lessMotion()) return;
    var canvas = document.createElement("canvas");
    canvas.className = "defi-ob-confetti";
    canvas.width = window.innerWidth;
    canvas.height = window.innerHeight;
    document.body.appendChild(canvas);
    var ctx = canvas.getContext("2d");
    var colors = ["#00f5ff", "#a855f7", "#2bd4a4", "#facc15", "#ff5d6c"];
    var pieces = [];
    for (var i = 0; i < 140; i++) {
      pieces.push({
        x: Math.random() * canvas.width,
        y: -20 - Math.random() * canvas.height * 0.5,
        vx: (Math.random() - 0.5) * 4,
        vy: 3 + Math.random() * 5,
        rot: Math.random() * 360, vr: (Math.random() - 0.5) * 8,
        s: 6 + Math.random() * 6,
        c: colors[Math.floor(Math.random() * colors.length)],
      });
    }
    var start = performance.now();
    function frame(t) {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      pieces.forEach(function (p) {
        p.x += p.vx; p.y += p.vy; p.rot += p.vr;
        p.vy += 0.06;
        ctx.save(); ctx.translate(p.x, p.y); ctx.rotate(p.rot * Math.PI / 180);
        ctx.fillStyle = p.c; ctx.fillRect(-p.s / 2, -p.s / 2, p.s, p.s * 0.45);
        ctx.restore();
      });
      if (t - start < 3500) requestAnimationFrame(frame);
      else canvas.remove();
    }
    requestAnimationFrame(frame);
  }

  /* ---------- Modal markup ---------- */
  function ensureModal() {
    if (document.getElementById("defi-ob")) return;
    var html =
      '<div id="defi-ob-backdrop" class="defi-ob-backdrop" role="presentation">' +
        '<div id="defi-ob" class="defi-ob" role="dialog" aria-modal="true" aria-labelledby="defi-ob-title" tabindex="-1">' +
          '<button type="button" class="defi-ob__close" id="defi-ob-close" aria-label="Close">×</button>' +
          '<div class="defi-ob__progress" id="defi-ob-progress">' +
            '<span class="defi-ob__dot"></span><span class="defi-ob__dot"></span>' +
            '<span class="defi-ob__dot"></span><span class="defi-ob__dot"></span>' +
          '</div>' +
          '<div id="defi-ob-body"></div>' +
        '</div>' +
      '</div>';
    var wrap = document.createElement("div");
    wrap.innerHTML = html;
    document.body.appendChild(wrap.firstChild);

    document.getElementById("defi-ob-close").addEventListener("click", function () {
      finishOnboarding("skipped");
    });
    document.getElementById("defi-ob-backdrop").addEventListener("click", function (e) {
      if (e.target.id === "defi-ob-backdrop") finishOnboarding("skipped");
    });
    document.addEventListener("keydown", onModalKeydown);
  }

  /* ---------- Keyboard + focus ----------
     aria-modal tells assistive tech the page behind is inert, but the browser
     does not enforce it: without this, the dialog opened with focus on <body>,
     Tab walked straight into the dashboard underneath, and closing it left
     focus wherever the destroyed button had been. */

  var FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), ' +
                  'textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
  var returnFocusTo = null;

  function isOpen() {
    var bd = document.getElementById("defi-ob-backdrop");
    return !!(bd && bd.classList.contains("is-open"));
  }

  function tabbables() {
    var dlg = document.getElementById("defi-ob");
    return Array.prototype.filter.call(dlg.querySelectorAll(FOCUSABLE), function (el) {
      return el.getClientRects().length > 0;
    });
  }

  // Step 1's "Connect wallet" opens the wallet picker, itself an aria-modal
  // dialog, on top of this one. While it is showing it owns the keyboard:
  // trapping Tab here would drag focus out of it, and Escape should close
  // only the picker, not both.
  function anotherModalOnTop() {
    var mine = document.getElementById("defi-ob");
    return Array.prototype.some.call(document.querySelectorAll('[aria-modal="true"]'), function (el) {
      return el !== mine && el.getClientRects().length > 0;
    });
  }

  function onModalKeydown(e) {
    if (!isOpen() || anotherModalOnTop()) return;
    // A held Enter key is one press: it must not go on to the buttons that come up next.
    if (e.repeat && e.key === "Enter") { e.preventDefault(); return; }
    var dlg = document.getElementById("defi-ob");
    if (e.key === "Escape") {
      e.preventDefault();
      finishOnboarding("skipped");
      return;
    }
    if (e.key !== "Tab") return;
    var items = tabbables();
    if (!items.length) { e.preventDefault(); dlg.focus(); return; }
    var first = items[0], last = items[items.length - 1];
    var active = document.activeElement;
    // Focus that is not on one of the dialog's controls (on <body> after a
    // disabled button lost it, or on the heading the dialog opened on) is
    // moved to the first or last control rather than left to continue
    // through the page behind.
    if (items.indexOf(active) === -1) {
      e.preventDefault();
      (e.shiftKey ? last : first).focus();
    } else if (e.shiftKey && active === first) {
      e.preventDefault(); last.focus();
    } else if (!e.shiftKey && active === last) {
      e.preventDefault(); first.focus();
    }
  }

  // The heading, not the first button: the first button is the close "×", and
  // landing there makes a screen reader announce "Close" before the user has
  // been told what the dialog is. The heading is focusable only by script.
  function focusDialogStart() {
    var title = document.getElementById("defi-ob-title");
    var target = title || document.getElementById("defi-ob");
    if (title) title.setAttribute("tabindex", "-1");
    target.focus({ preventScroll: true });
  }

  function setProgress(step) {
    var dots = document.querySelectorAll("#defi-ob-progress .defi-ob__dot");
    dots.forEach(function (d, i) {
      d.classList.toggle("is-done", i < step - 1);
      d.classList.toggle("is-current", i === step - 1);
    });
  }

  function openModal() {
    if (!isOpen()) {
      var prev = document.activeElement;
      returnFocusTo = prev && prev !== document.body ? prev : null;
    }
    var bd = document.getElementById("defi-ob-backdrop");
    bd.inert = false;
    bd.classList.add("is-open");
    focusDialogStart();
    keepFocusThroughLoad();
  }

  // The dialog can open while later scripts are still loading (#537). If the
  // address has a #fragment, the browser only applies it as loading finishes,
  // and then clears focus when the target cannot take it. Put focus back once,
  // unless something else has it by then.
  function keepFocusThroughLoad() {
    if (!location.hash || document.readyState === "complete") return;
    window.addEventListener("load", function () {
      requestAnimationFrame(function () {
        requestAnimationFrame(function () {
          if (!isOpen() || anotherModalOnTop()) return;
          if (!document.activeElement || document.activeElement === document.body) focusDialogStart();
        });
      });
    }, { once: true });
  }
  function closeModal() {
    var bd = document.getElementById("defi-ob-backdrop");
    if (!bd) return;
    var wasOpen = bd.classList.contains("is-open");
    bd.classList.remove("is-open");
    // The CSS hides the closed dialog with visibility, but only once its
    // 240ms fade has finished. inert takes it out of the tab order at once,
    // so a Tab pressed during the fade cannot land on a vanishing button.
    bd.inert = true;
    // Hand focus back to whatever opened the dialog. When it opened by itself
    // on page load there is no such element and focus simply leaves the
    // now-hidden dialog for the document.
    if (wasOpen) {
      var dlg = document.getElementById("defi-ob");
      var target = returnFocusTo;
      returnFocusTo = null;
      if (target && !document.contains(target)) target = document.getElementById("defi-main"); // the line that offered the tour is gone
      if (target) target.focus({ preventScroll: true });
      else if (dlg.contains(document.activeElement)) document.activeElement.blur();
    }
  }

  /* ---------- Steps ---------- */

  function renderStep(step) {
    setOb({ status: "in_progress", step: step });
    setProgress(step);
    var body = document.getElementById("defi-ob-body");
    if (step === 1) renderStep1(body);
    else if (step === 2) renderStep2(body);
    else if (step === 3) renderStep3(body);
    else renderStep4(body);
    // Replacing the body destroys the button that advanced the step, which
    // drops focus to <body>. Put it on the new step's heading instead.
    if (isOpen()) focusDialogStart();
  }

  var SIGN_IN = "Sign in with a wallet →";

  // Why the sign-in did not finish, in words. A wallet refuses with a number, and
  // DefiAuth throws "nonce_failed:<code>" or "verify_failed:<code>".
  function signInFailed(e) {
    var msg = String((e && e.message) || "");
    if ((e && typeof e.code === "number") || /user_rejected|user denied|cancel/i.test(msg)) {
      return "Your wallet did not sign the request, so you are not signed in. Try again and approve it there.";
    }
    if (e instanceof TypeError) return "No answer from DeFi Scoring, so you are not signed in. Check your connection and try again.";
    if (/^verify_failed:/.test(msg)) return "The signature was not accepted, so you are not signed in. Try again and approve the request within 5 minutes.";
    return "The sign-in did not finish, so you are not signed in. Try again, or use another way to sign in.";
  }

  function renderStep1(body) {
    var signedIn = window.DefiAuth && window.DefiAuth.snapshot().isSignedIn;
    var accountUrl = '/account/?next=' + encodeURIComponent(location.pathname + location.search + location.hash);
    body.innerHTML =
      '<div class="defi-ob__step-tag">Step 1 of 4</div>' +
      '<h2 class="defi-ob__title" id="defi-ob-title">Welcome to DeFi Scoring</h2>' +
      '<p class="defi-ob__desc">' +
        'We turn your on-chain history into a 300–850 credit score, monitor your ' +
        'positions, and alert you before things go wrong.' +
      '</p>' +
      (signedIn ? '' :
      // Two different asks, kept apart: connecting a wallet only reveals a
      // public address; the dashboard is keyed to the account that signing in
      // creates. Scanning itself needs no signature.
      '<p class="defi-ob__desc">' +
        'Connecting a wallet shares only its public address. To keep your score, alerts and ' +
        'linked wallets on this dashboard we then ask you to sign one message, which proves ' +
        'you control that address. Signing is not a transaction: it costs no gas, moves no ' +
        'funds and never reveals your private keys.' +
      '</p>') +
      '<p class="defi-ob__error" id="ob-signin-error" role="alert"></p>' +
      '<div class="defi-ob__actions">' +
        '<button class="defi-ob__skip" id="ob-skip">Skip for now</button>' +
        (signedIn ? '' : '<a class="defi-ob__skip" id="ob-account">Other sign-in options</a>') +
        '<button class="defi-btn defi-btn--primary" id="ob-signin">' +
          (signedIn ? "Continue →" : SIGN_IN) +
        '</button>' +
      '</div>';

    if (!signedIn) document.getElementById("ob-account").href = accountUrl;
    document.getElementById("ob-skip").addEventListener("click", function () { finishOnboarding("skipped"); });
    document.getElementById("ob-signin").addEventListener("click", async function () {
      var btn = this;
      if (!domReady) { // the wallet picker and step 2's scripts run after this file
        if (btn.getAttribute("aria-busy") === "true") return;
        var label = btn.textContent;
        btn.setAttribute("aria-busy", "true"); // not disabled: disabling would drop keyboard focus
        btn.textContent = "Loading…";
        await scriptsRun();
        btn.removeAttribute("aria-busy"); btn.textContent = label;
        if (!isOpen()) return; // closed while waiting
      }
      var session = window.DefiAuth.snapshot();
      if (session.isSignedIn) {
        renderStep(2);
        return;
      }
      var error = document.getElementById("ob-signin-error");
      error.textContent = "";
      btn.disabled = true; btn.textContent = "Connecting…";
      try {
        // Route through the wallet modal — on desktop it shows the wallet
        // picker (MetaMask, Coinbase, Trust, Phantom, Rabby, …); on mobile
        // Safari/Chrome it deeplinks into the wallet's in-app dApp browser
        // where window.ethereum is then injected. Without this we'd hit
        // "no_wallet_extension" on every iOS user since Safari has no
        // extensions.
        if (!window.DefiWallet || typeof window.DefiWallet.connect !== "function") {
          throw new Error("wallet_picker_missing");
        }
        var addr = await window.DefiWallet.connect(btn);
        if (!addr) {
          // User closed the modal or rejected the request — silently reset
          // the button instead of throwing.
          btn.disabled = false; btn.textContent = SIGN_IN;
          return;
        }
        btn.textContent = "Signing…";
        // Use the picked provider's signer (falls back to window.ethereum
        // if the modal wasn't used, e.g. in-app browser auto-connect).
        var signFn = (window.DefiWallet && window.DefiWallet.signMessage) ||
                     window.DefiAuth.metamaskSign;
        await window.DefiAuth.signIn(addr, signFn);
        renderStep(2);
      } catch (e) {
        btn.disabled = false; btn.textContent = SIGN_IN;
        console.warn("[tour] sign-in did not finish:", e);
        if (!error.isConnected) return; // closed, and opened again since
        error.textContent = signInFailed(e);
        btn.focus();
        btn.scrollIntoView({ block: "nearest" }); // the message can push it out of a low dialog
      }
    });
  }

  function renderStep2(body) {
    body.innerHTML =
      '<div class="defi-ob__step-tag">Step 2 of 4</div>' +
      '<h2 class="defi-ob__title" id="defi-ob-title">Your free DeFi credit score</h2>' +
      '<p class="defi-ob__desc">Reading what your wallet does on-chain: loans, balances, Uniswap positions, governance votes and its first transaction…</p>' +
      '<div id="ob-score-area" class="defi-ob__loading">Computing your score…</div>' +
      '<div class="defi-ob__actions">' +
        '<button class="defi-ob__skip" id="ob-skip2">Skip</button>' +
        '<button class="defi-btn defi-btn--primary" id="ob-next2" disabled>Next →</button>' +
      '</div>';

    document.getElementById("ob-skip2").addEventListener("click", function () { finishOnboarding("skipped"); });
    document.getElementById("ob-next2").addEventListener("click", function () { renderStep(3); });

    if (!window.DefiAuth.snapshot().primaryWallet) { noWallet(body); return; }
    runFirstScan();
  }

  // The place for an answer without a number: the same box as before, but the scan is over, so
  // nothing turns in it any more.
  function messageArea() {
    var area = document.getElementById("ob-score-area");
    area.classList.replace("defi-ob__loading", "defi-ob__message");
    return area;
  }

  // Signed in by email or Google, with no wallet linked: there is no address to score.
  function noWallet(body) {
    body.querySelector(".defi-ob__desc").remove();
    messageArea().innerHTML = '<p class="defi-ob__desc">Your score is worked out from a wallet, and your account has none yet. ' +
      'Use “Link a wallet” at the top of the dashboard to add one. You can still continue.</p>';
    document.getElementById("ob-next2").disabled = false;
  }

  async function runFirstScan() {
    var snap = window.DefiAuth.snapshot();
    var wallet = snap.primaryWallet;
    if (!wallet) {
      messageArea().textContent = "Sign in first.";
      return;
    }
    try {
      // The same read the dashboard makes (#180): one engine, one route.
      var r = await api("/api/wallet-score?wallet=" + encodeURIComponent(wallet));
      // Some response shapes nest under .data; tolerate both.
      var score = (r && r.score) || (r && r.data && r.data.score);
      // The band's name comes from the shared table, like every other surface.
      var band = typeof score === "number" && window.DefiBands ? window.DefiBands.forScore(score).label : (r && r.score_band) || "—";
      // No number while scores are paused (#820). And with a read missing nobody
      // knows that there is no history, only that no score could be made.
      var unread = [].concat((r && r.inputs_failed) || [], (r && r.inputs_unread) || []);
      var noScore = r && r.current_score_hold
        ? "Current scores are paused because a price feed has stopped. This is not about your wallet."
        : r && r.scored === false && r.reason !== "data_unavailable" && unread.length
        ? "Some of our data sources did not answer, and the others found no activity, so no score was computed." : "";
      if (noScore) {
        var said = document.getElementById("ob-score-area");
        said.classList.remove("defi-ob__loading");
        said.innerHTML = '<p style="margin:0 0 18px;text-align:center">' + noScore + " You can still continue.</p>";
        document.getElementById("ob-next2").disabled = false;
        bumpScanCount();
        return;
      }
      if (r && r.scored === false) {
        // #173: the score was withheld (no on-chain history, or no source
        // answered) — say that, not "backend unreachable", and show no number.
        // The answer's own explanation also names chains that were not read.
        var withheld = document.createElement("div");
        withheld.style.textAlign = "center";
        withheld.textContent = (r.explanation || (r.reason === "data_unavailable"
          ? "None of our data sources answered for this wallet just now, so no score was computed."
          : "This wallet has no on-chain history yet, so there is nothing to score.")) +
          " You can still continue.";
        messageArea().replaceChildren(withheld);
        document.getElementById("ob-next2").disabled = false;
        bumpScanCount();
        return;
      }
      if (typeof score !== "number") {
        messageArea().innerHTML =
          '<div style="color:var(--defi-warn);text-align:center">' +
          'We couldn\'t reach the scoring backend right now. You can still continue.' +
          '</div>';
        document.getElementById("ob-next2").disabled = false;
        bumpScanCount();
        return;
      }
      bumpScanCount();
      var area = document.getElementById("ob-score-area");
      area.classList.remove("defi-ob__loading");
      area.innerHTML =
        '<div class="defi-ob__score-display">' +
          '<div class="defi-ob__score-num">' + score + '</div>' +
          '<div class="defi-ob__score-band">' +
            '<strong>' + band + '</strong>' +
            // #523: no comparative claim; nothing measures how other wallets score.
            (r.status === "partial" ? "Some data sources did not answer, so this score is incomplete. " : "") +
            "We'll show you what moves it in a moment." +
          '</div>' +
        '</div>';
      document.getElementById("ob-next2").disabled = false;
      // #523: celebrate the top two bands of the shared table (score-bands.js),
      // not a typed 670 that is no band floor.
      var bands = window.DefiBands;
      var key = bands ? bands.keyFor(score) : null;
      if (key === "excellent" || key === "good") confetti();
    } catch (e) {
      messageArea().innerHTML =
        '<div style="color:var(--defi-warn);text-align:center">' +
        'Scoring failed: ' + (e.message || "unknown") + '</div>';
      document.getElementById("ob-next2").disabled = false;
    }
  }

  function renderStep3(body) {
    var snap = window.DefiAuth.snapshot();
    var isPaid = snap.tier && snap.tier !== "free";
    var canMake = isPaid && snap.primaryWallet;

    body.innerHTML =
      '<div class="defi-ob__step-tag">Step 3 of 4</div>' +
      '<h2 class="defi-ob__title" id="defi-ob-title">Stay protected</h2>' +
      '<p class="defi-ob__desc">' +
        'Borrowers get liquidated when their health factor drops below 1.0 — usually within minutes of a price move. ' +
        'Alert rules are evaluated on a 5-minute schedule, and we can email you when yours drops below 1.3, giving you time to top up collateral or repay.' +
      '</p>' +
      '<div class="defi-ob__alert-preview">' +
        '<strong>Suggested rule:</strong> we email you when your health factor falls below 1.3' +
        (snap.primaryWallet ? ' on wallet <code>' + snap.primaryWallet.slice(0, 10) + '…</code>' : '') +
        ', at most once an hour.' +
      '</div>' +
      (canMake ?
        '<div id="ob-alert-result" role="status" style="margin-bottom:14px;font-size:13px;overflow-wrap:anywhere"></div>' : '') +
      (!isPaid ?
        '<div class="defi-ob__upsell">' +
          '<h4>Alerts unlock with Pro ($15/mo)</h4>' +
          '<ul><li>Email + Telegram alerts, evaluated on a 5-minute schedule</li>' +
              '<li>Up to 10 active rules</li>' +
              '<li>30-day score history</li></ul>' +
        '</div>' : '') +
      '<div class="defi-ob__actions">' +
        '<button class="defi-ob__skip" id="ob-skip3">Skip</button>' +
        (canMake ?
          '<button class="defi-btn defi-btn--ghost" id="ob-skip-rule">Maybe later</button>' +
          '<button class="defi-btn defi-btn--primary" id="ob-create-rule">Create rule →</button>' :
          (isPaid ? '' : '<a class="defi-btn defi-btn--ghost" href="/pricing/" id="ob-go-pricing" style="text-decoration:none">See plans</a>') +
          '<button class="defi-btn defi-btn--primary" id="ob-next3">Next →</button>'
        ) +
      '</div>';

    document.getElementById("ob-skip3").addEventListener("click", function () { finishOnboarding("skipped"); });

    if (canMake) {
      loadRuleFile();
      document.getElementById("ob-skip-rule").addEventListener("click", function () { renderStep(4); });
      document.getElementById("ob-create-rule").addEventListener("click", function () { createRule(this); });
    } else {
      document.getElementById("ob-next3").addEventListener("click", function () { renderStep(4); });
      if (!isPaid) seePlans("ob-go-pricing");
    }
  }

  // The tour is over BEFORE the navigation, so that it doesn't pop up again on return.
  function seePlans(id) {
    document.getElementById(id).addEventListener("click", function () { finishOnboarding("complete"); });
  }

  // What "Create rule" does is in a file of its own, because few page views open
  // this step. It is loaded with the step, and by a press when it is not there.
  var RULE_FILE = document.currentScript.src.replace("onboarding.js", "onboarding-rule.js"), loading = null;
  function loadRuleFile() {
    if (window.DefiTourRule) return Promise.resolve();
    return loading = loading || new Promise(function (resolve) {
      var s = document.createElement("script");
      s.src = RULE_FILE;
      s.onload = s.onerror = function () { s.remove(); loading = null; resolve(); };
      document.head.appendChild(s);
    });
  }
  async function createRule(btn) {
    if (!window.DefiTourRule) {
      if (btn.getAttribute("aria-busy")) return;
      var label = btn.textContent, result = document.getElementById("ob-alert-result");
      if (result.firstChild) result.firstChild.style.visibility = "hidden"; // keeps its room, so nothing moves
      btn.setAttribute("aria-busy", "true"); // not disabled: disabling would drop keyboard focus
      btn.textContent = "Creating…";
      await loadRuleFile();
      btn.removeAttribute("aria-busy");
      btn.textContent = label;
      if (!window.DefiTourRule) {
        result.innerHTML = '<span style="color:var(--defi-bad)">Part of this page did not load, so no rule was made. Check your connection and try again.</span>';
        btn.scrollIntoView({ block: "center" }); // the message can push it out of a low dialog
        return;
      }
    }
    // Once the rule is made this step is done, also when the page is left before Next.
    var made = function () { setOb({ step: 4 }); };
    window.DefiTourRule(btn, { api: api, finish: finishOnboarding, step: renderStep, made: made });
  }

  function renderStep4(body) {
    body.innerHTML =
      '<div class="defi-ob__step-tag">Step 4 of 4</div>' +
      '<h2 class="defi-ob__title" id="defi-ob-title">You\'re all set</h2>' +
      '<p class="defi-ob__desc">' +
        'Your dashboard is ready. From here you can scan more wallets, build deeper rules, ' +
        'or explore the AI risk profiler.' +
      '</p>' +
      '<div class="defi-ob__upsell">' +
        '<h4>Want longer history & more wallets?</h4>' +
        '<ul>' +
          '<li><strong>Pro $15/mo</strong> — 30-day history, 3 wallets, 10 alert rules, email and Telegram</li>' +
          '<li><strong>Plus $49/mo</strong> — 1-year history, 10 wallets, 100 alert rules, webhook delivery</li>' +
        '</ul>' +
      '</div>' +
      '<div class="defi-ob__actions">' +
        '<a class="defi-btn defi-btn--ghost" href="/pricing/" id="ob-plans" style="text-decoration:none">See plans</a>' +
        '<button class="defi-btn defi-btn--primary" id="ob-finish">' + (atHome() ? "Open dashboard →" : "Finish") + '</button>' +
      '</div>';
    seePlans("ob-plans");
    document.getElementById("ob-finish").addEventListener("click", function () { finishOnboarding("complete"); });
  }

  function atHome() { return /^\/dashboard\/?$/.test(location.pathname); }

  function finishOnboarding(status) {
    setOb({ status: status, finished_at: Date.now() });
    closeModal();
  }

  /* ---------- Soft upgrade nudge ---------- */

  function bumpScanCount() {
    var n = parseInt(localStorage.getItem(KEY_SCAN) || "0", 10) + 1;
    localStorage.setItem(KEY_SCAN, String(n));
    return n;
  }

  // /dashboard/score/?wallet=… is where badges and shared cards lead, for a
  // reader who may have no wallet: nothing may stand in front of it.
  function isAddressLookup() {
    return /^\/dashboard\/score\/?$/.test(location.pathname) && new URLSearchParams(location.search).has("wallet");
  }

  function shouldShowNudge() {
    if (isAddressLookup()) return false;
    var snap = window.DefiAuth ? window.DefiAuth.snapshot() : { tier: "free" };
    if (snap.tier && snap.tier !== "free") return false;
    var n = parseInt(localStorage.getItem(KEY_SCAN) || "0", 10);
    if (n < NUDGE_AFTER_SCANS) return false;
    var st = readJson(KEY_NUDGE, {});
    if (st.dismissed_at && Date.now() - st.dismissed_at < NUDGE_REARM_MS) return false;
    return true;
  }

  function showBanner(banner) {
    // Inserting a banner ABOVE existing content pushes everything below it
    // down, which is a layout shift for every element on the page. Paint it
    // collapsed, then expand on the next frame: the expansion is a height
    // transition, and transitions the browser can attribute to an animation
    // are not counted as unexpected layout shift.
    banner.style.overflow = "hidden";
    banner.style.maxHeight = "0px";
    banner.style.opacity = "0";
    var host = document.querySelector(".defi-main") || document.querySelector(".defi-content") || document.body;
    // Under the top bar, inside the content, instead of beside the sidebar.
    var topbar = host.querySelector(".defi-topbar");
    if (topbar && topbar.parentNode) topbar.parentNode.insertBefore(banner, topbar.nextSibling);
    else host.insertBefore(banner, host.firstChild);
    requestAnimationFrame(function () {
      requestAnimationFrame(function () {
        banner.style.transition = "max-height 220ms ease, opacity 220ms ease";
        banner.style.maxHeight = banner.scrollHeight + "px";
        banner.style.opacity = "1";
        // Its text can take another line later, when the window gets narrower.
        setTimeout(function () { banner.style.maxHeight = banner.style.overflow = ""; }, 260);
      });
    });
  }

  /* ---------- The line that offers the tour ---------- */

  function removeLine() {
    var line = document.getElementById("defi-tour-line");
    if (line) line.remove();
  }

  function renderTourLine() {
    if (document.getElementById("defi-tour-line")) return;
    var line = document.createElement("div");
    line.id = "defi-tour-line";
    line.className = "defi-nudge defi-nudge--line";
    line.innerHTML =
      '<p class="defi-nudge__body">New here? <button type="button" class="defi-nudge__open">Take the 1-minute tour</button></p>' +
      '<button type="button" class="defi-nudge__close" aria-label="Dismiss the tour">×</button>';
    showBanner(line);
    line.querySelector(".defi-nudge__open").addEventListener("click", function () {
      window.DefiOnboarding.open();
      removeLine();
    });
    line.querySelector(".defi-nudge__close").addEventListener("click", function () {
      setOb({ status: "skipped", finished_at: Date.now() });
      removeLine();
      document.getElementById("defi-main").focus({ preventScroll: true });
    });
  }

  function renderNudge() {
    if (document.getElementById("defi-nudge") || document.getElementById("defi-tour-line")) return;
    if (!shouldShowNudge()) return;
    var banner = document.createElement("div");
    banner.id = "defi-nudge";
    banner.className = "defi-nudge";
    banner.innerHTML =
      '<span class="defi-nudge__icon">⚡</span>' +
      '<div class="defi-nudge__body">' +
        '<div class="defi-nudge__title">You\'re an active user — unlock more with Pro</div>' +
        '<div class="defi-nudge__sub">Get 30-day history, 3 wallets, 10 alert rules, and Telegram delivery.</div>' +
      '</div>' +
      '<a href="/pricing/" class="defi-nudge__cta">Upgrade →</a>' +
      '<button type="button" class="defi-nudge__close" aria-label="Dismiss">×</button>';
    showBanner(banner);
    banner.querySelector(".defi-nudge__close").addEventListener("click", function () {
      writeJson(KEY_NUDGE, { dismissed_at: Date.now() });
      banner.remove();
    });
  }

  /* ---------- Boot ---------- */

  function maybeOpenModal() {
    var st = getOb();
    var session = window.DefiAuth && window.DefiAuth.snapshot();
    if (st.status === "complete" || st.status === "skipped") return;
    if (isAddressLookup()) return;
    if (st.status === "new") {
      // The audit directory and its articles are public reading pages, and the
      // report form needs no wallet: a first visit there is not met with the
      // tour (#108). Someone already part way through the steps still resumes them.
      if (/^\/(audits|dashboard\/report-issue)(\/|$)/.test(location.pathname)) return;
      // `error`: the sign-in could not be checked, so this may be a member.
      if (!atHome() || (session && (session.isSignedIn || session.error))) { renderTourLine(); return; }
    } else if (session && session.isSignedIn && !session.primaryWallet) return;
    ensureModal();
    renderStep(st.step || 1);
    openModal();
  }

  // Open modal once DefiAuth has resolved its initial state, so step 1's
  // "Continue" vs "Connect" button shows the right label. Step 1 needs only
  // auth.js, which runs before this file, and is the largest thing a new
  // visitor sees, so it does not wait for the page's other scripts (#537).
  // Resuming at a later step does: those steps read scripts that run later.
  var authReady = window.DefiAuth && window.DefiAuth.init ? window.DefiAuth.init() : Promise.resolve();
  authReady.then(function () {
    return (getOb().step || 1) > 1 ? scriptsRun() : null;
  }).then(maybeOpenModal);
  Promise.all([authReady, scriptsRun()]).then(renderNudge);

  // Existing dashboard fires `defi:scan` on every manual rescan; count it
  // and re-evaluate whether to surface the nudge.
  document.addEventListener("defi:scan", function () {
    bumpScanCount();
    setTimeout(renderNudge, 200);
  });

  // Re-show evaluator when auth state flips (e.g. just upgraded → hide nudge).
  if (window.DefiAuth) {
    window.DefiAuth.subscribe(function () {
      var n = document.getElementById("defi-nudge");
      var snap = window.DefiAuth.snapshot();
      if (snap.tier && snap.tier !== "free" && n) n.remove();
    });
  }

  // Settings starts the tour again with these, and tests use them.
  window.DefiOnboarding = {
    open: function () {
      writeJson(KEY_OB, { status: "in_progress", step: 1 });
      ensureModal();
      renderStep(1);
      openModal();
    },
    reset: function () {
      localStorage.removeItem(KEY_OB);
      localStorage.removeItem(KEY_SCAN);
      localStorage.removeItem(KEY_NUDGE);
    },
    state: getOb,
  };
})();
