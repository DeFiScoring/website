/* DeFi Scoring – score-lookup.js
 *
 * The public score of any wallet address: /dashboard/score/?wallet=0x….
 * Badges, shared cards and watchlist rows link here, so it has to work for a
 * reader with no wallet and no account.
 *
 *   no `wallet` parameter                the reader's own page (dashboard-score.js)
 *   the wallet the dashboard is using    the same, their own page
 *   any other address                    a read-only view of its public score
 *   empty, or not an address             the address field; nothing is requested
 *
 * Rules:
 *   - Only GET /api/wallet-score is called, and the address goes nowhere else:
 *     not to localStorage, not to DefiState (what every other dashboard page
 *     takes for the reader's wallet) and not to telemetry.
 *   - Shown: the score, its band, date, model and coverage, and the five
 *     pillars with their weight and state. Never balances, positions, health
 *     factors or history, and nothing the reader could mistake for their own
 *     account.
 *   - While another address is on the page dashboard-score.js stays idle. It
 *     asks active() before it draws, and defi:score-own tells it that the page
 *     is the reader's own again.
 */
(function () {
  "use strict";

  var PATH = "/dashboard/score/";
  // The rule and the sentence of the address case in subject-search.js, which
  // only loads while the research screens are on. test/score-lookup.cjs
  // compares the two.
  var ADDRESS = /^0x[0-9a-f]{40}$/i;
  var NOT_ADDRESS = "That is not a wallet address. An address is 0x followed by 40 characters (0–9 and a–f).";

  function parse(text) {
    var t = String(text || "").trim();
    if (!t) return { kind: "empty", text: t, message: "Enter an address first." };
    if (ADDRESS.test(t)) return { kind: "address", text: t, address: t.toLowerCase() };
    return { kind: "invalid", text: t, message: /\.eth$/i.test(t) ? "ENS names are not supported. Paste the 0x address instead." : NOT_ADDRESS };
  }

  /* ---------- the public score ---------- */

  // The route DefiAPI.getScore() reads, but every way of not getting a score
  // keeps its own state, because each one needs its own next step. Only what
  // this page may show comes back: the engine's sentences are left out, they
  // quote balances, positions and health factors. `fresh` skips the copy the
  // browser may keep for two minutes, so asking again really asks again.
  async function publicScore(address, fresh, signal) {
    var api = window.DefiAPI, res, data = null;
    try {
      res = await api.requestScore(address, { cache: fresh ? "reload" : "default", signal: signal });
      if (res.ok) data = await res.json();
    } catch (e) {
      if (signal && signal.aborted) return { state: "aborted" };
      console.warn("public score:", e.message);
      return { state: "unavailable" };
    }
    if (!data || !data.success) {
      console.warn("public score: HTTP " + res.status);
      return { state: { 403: "refused", 429: "rate_limited" }[res.status] || "unavailable" };
    }
    if (data.current_score_hold) return { state: "paused", explanation: api.pausedText(data.current_score_hold) };
    var score = api.mapWalletScore(address, data);
    return {
      state: score.scored && Number.isFinite(score.score) ? "scored" : "unscored",
      score: score.score,
      coverage: score.coverage,
      missing: score.missing,
      reason: score.reason,
      model: score.model,
      updated_at: data.timestamp || null, // never the time of this visit
      factors: score.factors.map(function (f) {
        return { name: f.name, short: f.short, value: f.value, weight: f.weight, real: f.real, failed: f.failed, partly: f.partly, bound: f.bound };
      }),
    };
  }

  var view = "own";      // own | empty | invalid | public
  var shown = null;      // the address the public view is about
  var request = null;    // the read in progress; a newer one replaces it

  window.DefiScoreLookup = {
    parse: parse,
    publicScore: publicScore,
    /** True while the page is about an address in the URL, not the reader's own wallet. */
    active: function () { return view !== "own"; },
  };

  /* ---------- the page ---------- */

  var B = window.DefiBands, C = window.DefiCredential, S = window.DefiStatus;

  function el(id) { return document.getElementById(id); }
  var form = el("score-lookup"), input = el("score-lookup-address"), message = el("score-lookup-msg");
  var section = el("score-public"), body = el("score-public-body");
  if (!form || !section) return;

  var heading = document.querySelector(".defi-topbar__title h1");
  var crumb = document.querySelector(".defi-breadcrumb__page");
  var served = { title: document.title, heading: heading && heading.textContent, crumb: crumb && crumb.textContent };

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c];
    });
  }

  /* ---------- which page is this ---------- */

  function asked() {
    var q = new URLSearchParams(location.search);
    return q.has("wallet") ? parse(q.get("wallet")) : null;
  }

  // Read, never set: the wallet belongs to the session (wallet-picker.js).
  function isOwn(address) {
    var mine = window.DefiState && window.DefiState.wallet;
    return !!mine && mine.toLowerCase() === address;
  }

  function sync() {
    var q = asked();
    var next = !q ? "own" : q.kind !== "address" ? q.kind : isOwn(q.address) ? "own" : "public";
    var address = next === "public" ? q.address : null;
    if (next === view && address === shown) return;
    var wasOwn = view === "own";
    view = next; shown = address;
    if (request) { request.abort(); request = null; body.removeAttribute("aria-busy"); }
    title(address);
    section.hidden = view === "own";
    links();
    if (view === "own") {
      body.textContent = "";
      say("");
      input.value = "";
      document.dispatchEvent(new CustomEvent("defi:score-own"));
      return;
    }
    if (wasOwn) ["score-empty", "score-main"].forEach(function (id) { el(id).style.display = "none"; });
    input.value = q.text;
    say(view === "invalid" ? q.message : "", view === "invalid");
    if (view === "public") { read(false); return; }
    body.innerHTML = '<div class="defi-empty">You get the score, how much of it rests on live data, and the five pillars behind it. ' +
      'Balances, positions and history are never shown here.</div>';
  }

  function title(address) {
    var text = view === "own" ? null : address ? "Public score for " + short(address) : "Public wallet score";
    document.title = text ? text + " — DeFi Scoring" : served.title;
    if (heading) heading.textContent = text || served.heading;
    if (crumb) crumb.textContent = text ? "Public score" : served.crumb;
    section.setAttribute("aria-label", text || "Public score");
  }
  function short(address) { return window.DefiState.shorten(address); }

  // Before the session has answered nobody knows which of the two is true, so
  // neither link is shown.
  function links() {
    var s = window.DefiAuth && window.DefiAuth.snapshot();
    el("score-public-back").hidden = !(s && s.ready && s.isSignedIn);
    el("score-public-signin").hidden = !(s && s.ready && !s.isSignedIn);
  }

  /* ---------- the address field ---------- */

  function say(text, isError) {
    message.textContent = text;
    message.classList.toggle("is-error", !!isError);
    if (isError) input.setAttribute("aria-invalid", "true"); else input.removeAttribute("aria-invalid");
  }

  form.noValidate = true; // the message belongs beside the field, not in a browser bubble
  form.addEventListener("submit", function (ev) {
    ev.preventDefault();
    var q = parse(input.value);
    if (q.kind !== "address") { say(q.message, true); input.focus(); return; }
    say("");
    input.value = q.address;
    var now = asked();
    if (!now || now.address !== q.address) {
      history.pushState(null, "", PATH + "?wallet=" + q.address);
      sync();
    } else if (view === "public") read(true);
    if (view === "own") {
      input.value = "";
      say("That is the wallet you are using, so this is its own page.");
    }
    focusOn(view === "own" ? el("score-main") : section);
  });
  input.addEventListener("input", function () { if (message.textContent) say(""); });

  // The result replaces the page under the field, so focus follows it there.
  // That also closes the on-screen keyboard, which would cover the result. The
  // page only scrolls when the result starts out of sight or low on the screen.
  function focusOn(node) {
    if (!node || !node.getClientRects().length) return;
    node.setAttribute("tabindex", "-1");
    node.focus({ preventScroll: true });
    var top = node.getBoundingClientRect().top;
    if (top < 100 || top > window.innerHeight / 2) node.scrollIntoView();
  }

  /* ---------- the public view ---------- */

  async function read(fresh) {
    if (request) request.abort();
    var address = shown, mine = request = new AbortController(), answer;
    body.setAttribute("aria-busy", "true");
    body.innerHTML = S.block("loading", { title: "Public score", detail: "Reading this address on every scored chain. This can take a few seconds." });
    S.announce(section, "Reading the public score for " + short(address) + ".");
    try {
      answer = await publicScore(address, fresh, mine.signal);
    } catch (e) {
      console.warn("public score:", e.message);
      answer = { state: "unavailable" };
    }
    if (request !== mine) return;
    request = null;
    body.removeAttribute("aria-busy");
    draw(address, answer);
  }

  // What to say when no score came back, and whether asking again can help.
  var FAILED = {
    unavailable: { text: "The score could not be read just now. This says nothing about the wallet, and it is not a zero. Try again in a few minutes.", retry: true },
    rate_limited: { text: "Too many scores were checked in the last minute, from your network or for this address. Try again in a minute.", retry: true },
    refused: { text: "We cannot show a score for this address. Check that it is the one you meant, or check another address." },
  };

  function draw(address, answer) {
    if (answer.state === "scored" || answer.state === "unscored") {
      body.innerHTML = cardHtml(address, answer);
      S.announce(section, answer.state === "scored"
        ? "Public score for " + short(address) + ": " + answer.score + " out of " + B.MAX + ", " + B.labelFor(answer.score) + "."
        : C.unscoredHeadline(answer));
      return;
    }
    if (answer.state === "refused") {
      // The rule that refuses the score refuses the page too, so with this
      // address in the address bar a reload would show a bare error.
      history.replaceState(null, "", PATH + "?wallet=");
      view = "empty"; shown = null;
      title(null);
    }
    var f = answer.state === "paused" ? { text: answer.explanation + " This is not about the wallet. Try again later." } : FAILED[answer.state] || FAILED.unavailable;
    body.innerHTML = S.block("unavailable", { title: "Public score", detail: f.text }) + (f.retry ? RETRY : "");
    S.announce(section, f.text);
  }
  var RETRY = '<p class="defi-public__retry"><button type="button" class="defi-btn defi-btn--primary" data-score-retry>Try again</button></p>';

  section.addEventListener("click", function (ev) {
    if (!ev.target.closest("[data-score-retry]")) return;
    read(true);
    focusOn(section); // the button is gone
  });

  // #524: the two sentences every surface that shows this number states.
  var VALIDATION_STATUS = "Not yet validated against outcomes. It does not state a probability of default, loss or exploit.";
  var METHODOLOGY_URL = "/methodology/#model-versioning";

  // #220: the date is the score's own, never the time of this visit.
  function stampHtml(answer, scored) {
    var d = new Date(answer.updated_at || NaN), known = !isNaN(d.getTime());
    var bits = [known ? "Computed " + esc(d.toLocaleString()) : "Computed: date unavailable"];
    if (answer.model) bits.push("model " + esc(answer.model));
    if (scored) bits.push(VALIDATION_STATUS);
    bits.push('<a href="' + METHODOLOGY_URL + '" data-methodology>Methodology</a>');
    return '<div class="defi-cred__stamp" data-as-of="' + (known ? esc(answer.updated_at) : "") + '">' + bits.join(" · ") + "</div>";
  }

  function cardHtml(address, answer) {
    var scored = answer.state === "scored";
    var meta = scored ? B.forScore(answer.score) : B.UNKNOWN;
    return '<div class="defi-card defi-cred"><div class="defi-cred__head">' +
      '<div class="defi-cred__gauge">' + C.gaugeHtml(scored ? answer.score : null) + '</div>' +
      '<div class="defi-cred__summary">' +
        '<div class="defi-cred__band ' + (scored ? B.className(answer.score) + '">' : '" style="color:' + B.UNKNOWN.color + '">') +
          meta.glyph + " " + esc(meta.label) + (scored ? " · " + B.rangeFor(meta.key) : "") + '</div>' +
        (scored ? "" : '<div class="defi-cred__headline">' + esc(C.unscoredHeadline(answer)) + '</div>') +
        (scored && answer.missing ? '<div class="defi-cred__miss">' + C.incompleteHtml(answer).replace("data-score-again", "data-score-retry") + '</div>' : "") +
        '<div class="defi-public__address">' + esc(address) + '</div>' +
        stampHtml(answer, scored) +
        '<div class="defi-cred__cov">' + C.coverageHtml(answer.factors, answer.coverage, scored) + '</div>' +
      '</div></div>' +
      (scored
        ? '<ul class="defi-factors defi-public__pillars">' + answer.factors.map(pillarHtml).join("") + '</ul>' +
          '<p class="defi-card__delta defi-public__note">Balances, positions and history are not shown here. ' +
            'Fixed bonuses and penalties can also move the score; the <a href="/methodology/#adjustments">methodology</a> lists them.</p>'
        : answer.reason === "no_onchain_history"
        ? '<p class="defi-card__delta defi-public__note">A score needs something to read: a transaction, a balance, a DeFi position or a governance vote.</p>'
        : RETRY) +
      '</div>';
  }

  // A plain list: the pillars open no breakdown here, because that explains a
  // wallet's own positions. Every state is said in words, live data included.
  function pillarHtml(f) {
    var src = B.sourceFor(f.real, f.value != null, f.failed);
    var words = f.bound ? "Read from live data on some chains. The wallet may be older."
      : src.note || (f.partly ? "Partly read: some sources did not answer, so the real value can differ."
      : src.key === "observed" ? "Read from live data." : "Nothing was read for this pillar.");
    return '<li class="defi-factor' + (src.key === "observed" ? "" : " is-" + src.key) + '">' +
      '<div class="defi-factor__row">' +
        '<span class="defi-factor__name">' +
          '<span class="defi-factor__src" style="color:' + src.color + '" aria-hidden="true">' + src.glyph + '</span> ' + esc(f.name) +
        '</span>' +
        '<span class="defi-factor__num">' +
          '<b style="color:' + B.pillarTier(f.value).color + '">' + (f.value == null ? "—" : esc(f.value)) + '</b>' +
          '<span class="defi-factor__of"> / 100</span> ' +
          '<span class="defi-factor__weight">' + esc(f.weight) + '% weight</span>' +
        '</span>' +
      '</div>' +
      '<div class="defi-factor__bar"><div class="defi-factor__fill" style="width:' + (f.value == null ? 0 : f.value) + '%"></div></div>' +
      '<div class="defi-factor__detail">' + esc(words) + '</div>' +
    '</li>';
  }

  /* ---------- orchestration ---------- */

  window.addEventListener("popstate", sync);
  // After the event, so that a wallet chosen in the menu is known as a choice
  // (below) before the page decides whose it is.
  document.addEventListener("defi:wallet-changed", function () { Promise.resolve().then(sync); });
  // Choosing one of their own wallets in the menu asks for that wallet's page.
  window.addEventListener("defi:wallet-picked", function () {
    if (!asked()) return;
    history.pushState(null, "", PATH);
    sync();
  });
  document.addEventListener("defi:scan", function () { if (view === "public") read(true); });
  if (window.DefiAuth) window.DefiAuth.subscribe(links);

  sync();
  // They came to type an address, so the field is where to start.
  if (view === "empty" || view === "invalid") input.focus();
})();
