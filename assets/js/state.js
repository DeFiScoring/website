/* DeFi Scoring – state.js
 *
 * One vocabulary for "why is there no number here?" (issue #138).
 *
 * Every card, table row and chart that can fail to show a figure renders its
 * reason through this file, so a reader sees the same label, symbol and
 * sentence for the same situation everywhere, and an outage is never drawn
 * as a confirmed zero. The vocabulary is documented in
 * docs/state-vocabulary.md; test/states.mjs keeps the two in step.
 *
 * The data words follow the #119 data-status contract (status_version "1",
 * docs/data-status.md): observed, observed_zero, stale, partial, unavailable,
 * insufficient, unpriced, demo, conflicting. Each of those (except observed,
 * which shows the figure itself) is a state here under the same name, and
 * fromStatus() maps a wire status onto one. The other states (loading, empty,
 * no-holdings, withheld, error, signed-out, tier-limited) are display-only and
 * never appear on the wire. fromScan() still maps today's scan fields
 * (per-chain `errors[]`, `scored: false`) until those payloads carry status.
 *
 * Public API (window.DefiStatus — not DefiState, which dashboard.js already
 * uses for the connected wallet):
 *   STATES                       the vocabulary, keyed by state name
 *   block(state, opts)  -> html  the state-block: a card-sized explanation
 *   badge(state, opts)  -> html  the state-badge: an inline label for a cell
 *   line(state, opts)   -> html  the state-line: a notice above a page's main
 *                                content, one line that opens to the rest
 *   figure(value, state, fmt)    the formatted value, or the state label when
 *                                the state forbids showing a figure
 *   fromStatus(status|valueObj)  display state for a #119 status (null for
 *                                observed: show the figure)
 *   isUsable(state)              may it enter a total or score? (#119 USABLE)
 *   DATA_STATUSES, USABLE        the #119 words, for tests and adapters
 *   fromScan(portfolio)          { state, missing, total } from a scan answer
 *   freshness(asOf, now, budget) "stale" or null — thresholds belong to #109
 *   render(el, state, opts)      writes a block into el, maintains aria-busy
 *   announce(root, message)      the view's single polite live region
 *
 * Copy rule (#138 scope 4): a degraded state says what is missing, since
 * when, and what the reader can still rely on. It never prints 0, $0 or a
 * score for an input that could not be read.
 */
(function (root) {
  "use strict";

  // `figures: false` means the state is the answer: no number may be shown in
  // its place, because any number would be invented. `figures: true` means a
  // labelled number may be DISPLAYED; whether it may be ADDED into a real
  // total or score is `usable`, which follows the #119 contract exactly
  // (demo figures are shown, watermarked, but never usable). `announce` is how a
  // change INTO this state is spoken: "polite" through the view's live region,
  // "none" when the change is not news (the page simply has nothing to show).
  var STATES = {
    "loading": {
      label: "Loading", icon: "◌", tone: "neutral", figures: false, usable: false, announce: "none",
      sentence: "Fetching the latest data.",
    },
    "empty": {
      label: "Nothing to show", icon: "∅", tone: "neutral", figures: false, usable: false, announce: "none",
      sentence: "There is nothing here yet.",
    },
    "observed_zero": {
      label: "Observed zero", icon: "0", tone: "neutral", figures: true, usable: true, announce: "polite",
      sentence: "Every source answered, and the answer was zero.",
    },
    "no-holdings": {
      label: "No holdings", icon: "∅", tone: "neutral", figures: true, usable: true, announce: "polite",
      sentence: "The scan completed on every chain and found no balances.",
    },
    "unpriced": {
      label: "Unpriced", icon: "?", tone: "warn", figures: false, usable: false, announce: "polite",
      sentence: "The quantity is known but no price source answered, so no value is shown or counted.",
    },
    "stale": {
      label: "Stale", icon: "⏱", tone: "warn", figures: true, usable: true, announce: "polite",
      sentence: "This figure is older than its freshness budget.",
    },
    "partial": {
      label: "Partial", icon: "◐", tone: "warn", figures: true, usable: true, announce: "polite",
      sentence: "Some sources did not answer. Figures cover only the sources that did.",
    },
    "unavailable": {
      label: "Unavailable", icon: "✕", tone: "bad", figures: false, usable: false, announce: "polite",
      sentence: "The source did not answer. This is not a zero.",
    },
    "insufficient": {
      label: "Rating withheld", icon: "⊘", tone: "warn", figures: false, usable: false, announce: "polite",
      sentence: "There is not enough evidence to rate this, so no score is shown.",
    },
    "withheld": {
      label: "Withheld by review", icon: "⏸", tone: "warn", figures: false, usable: false, announce: "polite",
      sentence: "A reviewer has paused this rating while evidence is checked.",
    },
    "demo": {
      label: "Demo data", icon: "◇", tone: "info", figures: true, usable: false, announce: "none",
      sentence: "These are fixed example figures, not live data.",
    },
    "conflicting": {
      label: "Sources disagree", icon: "≠", tone: "warn", figures: false, usable: false, announce: "polite",
      sentence: "Sources disagree beyond tolerance. Both values are kept; no single figure is shown for them.",
    },
    "error": {
      label: "Something went wrong", icon: "!", tone: "bad", figures: false, usable: false, announce: "polite",
      sentence: "We could not display this. The fault is ours, not the source's.",
    },
    "signed-out": {
      label: "Sign in to see this", icon: "→", tone: "neutral", figures: false, usable: false, announce: "none",
      sentence: "This view belongs to an account.",
    },
    "tier-limited": {
      label: "Plan limit", icon: "↑", tone: "neutral", figures: false, usable: false, announce: "none",
      sentence: "Your plan does not include this view.",
    },
  };

  // The #119 vocabulary (worker/lib/data-status.js STATUSES and USABLE, at
  // status_version "1"). test/states.mjs pins these to that module.
  var STATUS_VERSION = "1";
  var DATA_STATUSES = ["observed", "observed_zero", "stale", "partial", "unavailable", "insufficient", "unpriced", "demo", "conflicting"];
  var USABLE = ["observed", "observed_zero", "stale", "partial"];

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  function get(state) {
    var s = STATES[state];
    if (!s) throw new Error("Unknown state '" + state + "'. Add it to STATES and docs/state-vocabulary.md first.");
    return s;
  }

  function fmtDate(asOf) {
    if (!asOf) return null;
    var d = asOf instanceof Date ? asOf : new Date(asOf);
    if (isNaN(d.getTime())) return null;
    // UTC and unambiguous: a reviewer comparing two screenshots must read the
    // same instant whatever their browser locale.
    return d.toISOString().slice(0, 16).replace("T", " ") + " UTC";
  }

  // opts:
  //   title     what this block is about ("Portfolio value")
  //   missing   what is missing ("2 of 5 chains unavailable")
  //   since     when it went missing or when the data dates from (ISO/Date)
  //   rely      what the reader can still rely on
  //   action    { label, href } a useful next step; { label, attr } is a button
  //             that a page script handles by that data attribute. `primary`
  //             draws either as the main button of the page
  //   detail    replaces the default sentence
  function block(state, opts) {
    var s = get(state);
    opts = opts || {};
    var when = fmtDate(opts.since);
    var parts = [];
    parts.push('<div class="defi-state defi-state--' + esc(state) + ' defi-state--' + s.tone + '" data-state="' + esc(state) + '">');
    parts.push('<span class="defi-state__icon" aria-hidden="true">' + esc(s.icon) + '</span>');
    parts.push('<div class="defi-state__body">');
    parts.push('<p class="defi-state__label"><strong>' + esc(s.label) + '</strong>' +
      (opts.title ? '<span class="defi-state__title"> · ' + esc(opts.title) + '</span>' : "") + '</p>');
    parts.push('<p class="defi-state__sentence">' + esc(opts.detail || s.sentence) + '</p>');
    if (opts.missing) parts.push('<p class="defi-state__missing"><span class="defi-state__k">Missing:</span> ' + esc(opts.missing) + '</p>');
    if (when) {
      var sinceLabel = state === "stale" || state === "demo" ? "As of:" : "Since:";
      parts.push('<p class="defi-state__since"><span class="defi-state__k">' + sinceLabel + '</span> <time datetime="' +
        esc(new Date(opts.since).toISOString()) + '">' + esc(when) + '</time></p>');
    }
    if (opts.rely) parts.push('<p class="defi-state__rely"><span class="defi-state__k">Still reliable:</span> ' + esc(opts.rely) + '</p>');
    if (opts.action && (opts.action.href || opts.action.attr)) parts.push('<p class="defi-state__action">' + actionHtml(opts.action) + '</p>');
    parts.push('</div></div>');
    return parts.join("");
  }

  function actionHtml(a) {
    var label = esc(a.label || "Continue");
    if (a.href) return '<a href="' + esc(a.href) + '"' + (a.primary ? ' class="defi-btn defi-btn--primary"' : "") + '>' + label + '</a>';
    if (!/^data-[a-z-]+$/.test(a.attr)) throw new Error("A block action needs an href or a data attribute, got '" + a.attr + "'.");
    return '<button type="button" class="defi-btn defi-btn--' + (a.primary ? "primary" : "ghost") + '" ' + a.attr + '>' + label + '</button>';
  }

  // Inline label for a table cell, chart tooltip or stat card. The visible
  // text carries the meaning; colour and symbol only reinforce it.
  function badge(state, opts) {
    var s = get(state);
    opts = opts || {};
    var text = opts.text || s.label;
    var title = opts.title || s.sentence;
    return '<span class="defi-state-badge defi-state-badge--' + s.tone + '" data-state="' + esc(state) +
      '" title="' + esc(title) + '"><span aria-hidden="true">' + esc(s.icon) + '</span> ' + esc(text) + '</span>';
  }

  // A notice that must not push the page's own content down: the label and what
  // it means are always in view, the rest opens under them.
  // opts: title and detail as in block(); more, rely: what opens
  function line(state, opts) {
    var s = get(state);
    opts = opts || {};
    var head = '<span class="defi-state__icon" aria-hidden="true">' + esc(s.icon) + '</span><span class="defi-line__text"><strong>' + esc(s.label) + '</strong> · ' +
      (opts.title ? esc(opts.title) + ': ' : "") + esc(opts.detail || s.sentence);
    var rest = (opts.more ? '<p>' + esc(opts.more) + '</p>' : "") +
      (opts.rely ? '<p><span class="defi-state__k">Still reliable:</span> ' + esc(opts.rely) + '</p>' : "");
    var tag = rest ? "details" : "div", name = 'defi-state defi-line defi-state--' + esc(state) + ' defi-state--' + s.tone;
    return '<' + tag + ' class="' + name + '" data-state="' + esc(state) + '">' +
      (rest ? '<summary>' + head + ' <span class="defi-line__more">Details</span></span></summary><div class="defi-line__rest">' + rest + '</div>' : head + '</span>') + '</' + tag + '>';
  }

  // The figure, or the state's label when the state forbids a figure. Use it
  // wherever a number is written so that "unavailable" can never become "$0".
  // Returns plain text; callers that need markup use badge().
  function figure(value, state, fmt) {
    if (state && !get(state).figures) return get(state).label;
    if (value == null || (typeof value === "number" && !isFinite(value))) return STATES.unavailable.label;
    return fmt ? fmt(value) : String(value);
  }

  // Map today's portfolio scan answer onto a state until #119 defines status
  // fields on the wire. A chain with `error` or a non-empty `errors[]` could
  // not be read; one without is a real observation.
  function fromScan(portfolio) {
    var p = portfolio || {};
    var chains = Array.isArray(p.chains) ? p.chains : Array.isArray(p.chainSummaries) ? p.chainSummaries : [];
    var total = chains.length;
    var failed = chains.filter(function (c) { return c && (c.error || (c.errors && c.errors.length)); }).length;
    if (!total) return { state: "unavailable", total: 0, failed: 0, missing: "No chain answered" };
    var positions = Array.isArray(p.positions) ? p.positions.length : Number(p.totalTokens || 0);
    // What a partly read chain did hold is still shown.
    if (failed === total && positions) return { state: "partial", total: total, failed: failed, missing: "No chain could be read in full" };
    if (failed === total) return { state: "unavailable", total: total, failed: failed, missing: "All " + total + " chains unavailable" };
    if (failed > 0) {
      return { state: "partial", total: total, failed: failed,
        missing: failed + " of " + total + " chain" + (total === 1 ? "" : "s") + " unavailable" };
    }
    if (!positions) return { state: "no-holdings", total: total, failed: 0, missing: null };
    return { state: null, total: total, failed: 0, missing: null };
  }

  // A #119 status word, or a value object carrying one, to the state to
  // display. `observed` needs no state: show the figure. A word outside the
  // vocabulary is a contract violation on our side, so it reads as `error`,
  // never as a figure.
  function fromStatus(x) {
    var st = x && typeof x === "object" ? x.status : x;
    if (st === "observed") return null;
    if (DATA_STATUSES.indexOf(st) >= 0) return st;
    return "error";
  }

  // May a value in this state enter a real total or score? `null` (a plain
  // observed figure) may; every state answers by its `usable` flag.
  function isUsable(state) {
    if (state == null || state === "observed") return true;
    return !!get(state).usable;
  }

  // A wallet score answer: `scored: false` or a null score means withheld.
  function fromScore(score) {
    if (!score) return "unavailable";
    if (score.scored === false || score.score == null) return "insufficient";
    return null;
  }

  // Stale or not. The budget is the caller's: per-source budgets are #109's.
  function freshness(asOf, now, budgetMs) {
    var t = asOf instanceof Date ? asOf.getTime() : Date.parse(asOf);
    if (!isFinite(t) || !(budgetMs > 0)) return null;
    var n = now instanceof Date ? now.getTime() : (now == null ? Date.now() : Number(now));
    return n - t > budgetMs ? "stale" : null;
  }

  // ---- DOM helpers (browser only) -------------------------------------------

  // The view's one polite live region. Created on first use as the last child
  // of the view root, and reused, so two widgets never talk over each other.
  function liveRegion(rootEl) {
    var doc = rootEl.ownerDocument || document;
    var r = rootEl.querySelector("[data-defi-live]");
    if (!r) {
      r = doc.createElement("div");
      r.setAttribute("data-defi-live", "");
      r.setAttribute("role", "status");
      r.setAttribute("aria-live", "polite");
      r.className = "defi-sr-only";
      rootEl.appendChild(r);
    }
    return r;
  }

  function announce(rootEl, message) {
    var r = liveRegion(rootEl);
    // Clear then set on the next frame so repeating the same message is still
    // spoken.
    r.textContent = "";
    var set = function () { r.textContent = message; };
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(set); else set();
  }

  // Write a state into a region. Loading marks it busy; anything else clears
  // busy. States that announce speak through the view's live region (opts.view
  // or the closest [data-defi-view], else the document body).
  function render(el, state, opts) {
    if (!el) return;
    opts = opts || {};
    if (state === "loading") el.setAttribute("aria-busy", "true");
    else el.removeAttribute("aria-busy");
    el.innerHTML = state ? block(state, opts) : "";
    if (!state) return;
    var s = get(state);
    if (s.announce === "polite") {
      var view = opts.view || (el.closest && el.closest("[data-defi-view]")) || (el.ownerDocument || document).body;
      announce(view, s.label + (opts.title ? ": " + opts.title : "") + (opts.missing ? ". " + opts.missing : "") + ".");
    }
  }

  var api = {
    STATES: STATES, block: block, badge: badge, line: line, figure: figure,
    fromScan: fromScan, fromScore: fromScore, freshness: freshness,
    fromStatus: fromStatus, isUsable: isUsable,
    STATUS_VERSION: STATUS_VERSION, DATA_STATUSES: DATA_STATUSES, USABLE: USABLE,
    render: render, announce: announce, liveRegion: liveRegion,
  };
  root.DefiStatus = api;
})(typeof window !== "undefined" ? window : globalThis);

// The Research link of the breadcrumb: _includes/research-crumbs.html.
(function (w) {
  "use strict";
  function indexHref(saved, asOf) {
    var p = new URLSearchParams(saved || "");
    if (/^\d{4}-\d\d-\d\d$/.test(asOf || "")) {
      if (p.get("as_of") !== asOf) p.delete("page"); // other snapshot, other pages
      p.set("as_of", asOf);
    }
    return "/research/" + (String(p) && "?" + p);
  }
  w.DefiTrail = { indexHref: indexHref };
  var nav = w.document && document.querySelector && document.querySelector("[data-rs-crumbs]");
  if (!nav || !nav.querySelector("[data-crumb]")) return; // /research/ has no link back
  w.DefiTrail.here = function () {
    var s = "";
    try { s = sessionStorage.getItem("defi.research.index"); } catch (e) { /* blocked: date only */ }
    return indexHref(s, nav.dataset.asOf || new URLSearchParams(location.search).get("as_of"));
  };
  function update() { nav.querySelector("[data-crumb]").href = w.DefiTrail.here(); }
  update();
  ["pointerover", "pointerdown", "focusin"].forEach(function (t) { nav.addEventListener(t, update); });
})(globalThis);

// The section nav of the research pages (_includes/research-nav.html): the
// reader's filters, date and selection on its links, by the rule above.
(function (w) {
  "use strict";
  var nav = w.document && document.querySelector && document.querySelector("[data-rs-nav]");
  if (!nav) return;
  function part(name) { return nav.querySelector('[data-nav="' + name + '"]'); }
  function update() {
    // The index holds its view in its own address; the other pages remember it.
    var href = w.DefiTrail.here ? w.DefiTrail.here() : "/research/" + location.search, index = part("index"), compare = part("compare");
    if (index) index.href = href;
    if (!compare) return;
    var q = new URLSearchParams(href.split("?")[1]), ids = (q.get("compare") || "").split(",").filter(Boolean), asOf = q.get("as_of");
    compare.hidden = ids.length < 2;
    part("count").textContent = ids.length;
    compare.href = "/research/compare/?ids=" + ids.map(encodeURIComponent).join("%2C") + (asOf ? "&as_of=" + encodeURIComponent(asOf) : "");
  }
  update();
  document.addEventListener("defi:query", update, true); // sent by the index, does not bubble
  ["pageshow", "popstate"].forEach(function (t) { w.addEventListener(t, update); });
  ["pointerover", "pointerdown", "focusin"].forEach(function (t) { nav.addEventListener(t, update); });
})(globalThis);
